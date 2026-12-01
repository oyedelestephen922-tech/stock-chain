// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "forge-std/Test.sol";
import {ElyOracle} from "../ElyOracle.sol";
import {ElyCashOptions} from "../ElyCashOptions.sol";
import {ElyCallVault} from "../ElyCallVault.sol";
import {ChainBuyback, IV4Quoter} from "../ChainBuyback.sol";

contract KTok {
    string public symbol; uint8 public decimals; uint256 public totalSupply; bool public burnable;
    mapping(address => uint256) public balanceOf; mapping(address => mapping(address => uint256)) public allowance;
    constructor(string memory s, uint8 d) { symbol = s; decimals = d; }
    function setBurnable(bool b) external { burnable = b; }
    function mint(address to, uint256 a) external { balanceOf[to] += a; totalSupply += a; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { balanceOf[msg.sender] -= a; balanceOf[to] += a; return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) { allowance[f][msg.sender] -= a; balanceOf[f] -= a; balanceOf[to] += a; return true; }
    function burn(uint256 a) external { require(burnable, "no burn"); balanceOf[msg.sender] -= a; totalSupply -= a; }
}

contract MockStateView {
    mapping(bytes32 => uint160) public sqrtP;
    function set(bytes32 id, uint160 p) external { sqrtP[id] = p; }
    function getSlot0(bytes32 id) external view returns (uint160, int24, uint24, uint24) { return (sqrtP[id], 0, 0, 0); }
}

contract MockQuoter {
    uint256 public rate; // chain units out per 1 USDC unit, 1e18-scaled
    function setRate(uint256 r) external { rate = r; }
    function quoteExactInputSingle(IV4Quoter.QuoteExactSingleParams memory p) external view returns (uint256, uint256) {
        return ((uint256(p.exactAmount) * rate) / 1e18, 0);
    }
}

/// Pays `rate` chain per USDC to the caller and pulls USDC through the caller's Permit2-style approval (simplified).
contract MockRouter {
    KTok public chain; KTok public usdc; MockQuoter public q; uint256 public skimBps;
    constructor(KTok c, KTok u, MockQuoter q_) { chain = c; usdc = u; q = q_; }
    function setSkim(uint256 b) external { skimBps = b; }
    function execute(bytes calldata, bytes[] calldata inputs, uint256) external payable {
        (, bytes[] memory params) = abi.decode(inputs[0], (bytes, bytes[]));
        (, uint256 amountIn) = abi.decode(params[1], (address, uint256));
        usdc.transferFrom(msg.sender, address(this), amountIn); // test permit2 == router
        uint256 out = (amountIn * q.rate()) / 1e18;
        out -= (out * skimBps) / 10_000;
        chain.transfer(msg.sender, out);
    }
    // Permit2 interface (test uses the router as permit2 too)
    function approve(address, address, uint160, uint48) external {}
}

contract KeeperSystemTest is Test {
    KTok usdc; KTok tsla; MockStateView sv; ElyOracle oracle; ElyCashOptions opt;
    address owner = address(0xA11CE); address keeper = address(0xBEE); address fees = address(0xFEE5);
    address writer = address(0xB0B); address buyer = address(0xCAFE); address alice = address(0xA1); address bob = address(0xB2);
    uint256 constant SH = 1e8; uint256 constant USD = 1e6;
    ElyOracle.PoolKey key;
    bytes32 poolId;
    uint256 expiry;

    function setUp() public {
        vm.warp(1_796_000_000); // Dec 2026
        usdc = new KTok("USDC", 6); tsla = new KTok("EQTSLA", 8); sv = new MockStateView();
        oracle = new ElyOracle(address(sv), address(usdc), owner, keeper, 1_000);
        key = ElyOracle.PoolKey(address(tsla), address(usdc), 0x800000, 50, address(0x1234));
        poolId = keccak256(abi.encode(key));
        _setPool(400 * USD);
        vm.prank(owner); oracle.list(address(tsla), key);
        opt = new ElyCashOptions(address(usdc), address(oracle), owner, fees, 100);
        expiry = oracle.nextExpiry(block.timestamp + 2 days);
        address[5] memory us = [writer, buyer, alice, bob, keeper];
        for (uint256 i; i < 5; i++) {
            usdc.mint(us[i], 1_000_000 * USD); tsla.mint(us[i], 100 * SH);
            vm.startPrank(us[i]); usdc.approve(address(opt), type(uint256).max); tsla.approve(address(opt), type(uint256).max); vm.stopPrank();
        }
    }

    // sqrtPriceX96 for `price` USDC units per whole 8-dec share: ratio = price / 1e8
    function _setPool(uint256 price) internal {
        uint256 ratioX192 = (price << 192) / 1e8;
        sv.set(poolId, uint160(_sqrt(ratioX192)));
    }

    function _sqrt(uint256 x) internal pure returns (uint256 z) { z = x; uint256 y = (x + 1) / 2; while (y < z) { z = y; y = (x / y + y) / 2; } }

    function _settle(uint256 price) internal {
        _setPool(price);
        vm.warp(expiry + 1 hours);
        address[] memory t = new address[](1); t[0] = address(tsla);
        uint256[] memory p = new uint256[](1); p[0] = price;
        vm.prank(keeper); oracle.recordSettlement(expiry, t, p);
    }

    // ─── Oracle ───────────────────────────────────────────────────────────────

    function testOraclePoolPriceAndBand() public {
        assertApproxEqRel(oracle.poolPrice(address(tsla)), 400 * USD, 1e12);
        address[] memory t = new address[](1); t[0] = address(tsla);
        uint256[] memory p = new uint256[](1); p[0] = 430 * USD; // +7.5% inside 10%
        vm.prank(keeper); oracle.pushPrices(t, p);
        (uint256 px,) = oracle.latest(address(tsla)); assertEq(px, 430 * USD);
        p[0] = 445 * USD; // +11.25%
        vm.prank(keeper); vm.expectRevert(); oracle.pushPrices(t, p);
        vm.prank(writer); vm.expectRevert(ElyOracle.NotKeeper.selector); oracle.pushPrices(t, p);
    }

    function testOracleSettlementRules() public {
        assertTrue(oracle.isExpiry(expiry));
        assertEq((expiry - 1 days - 21 hours) % 1 weeks, 0);
        address[] memory t = new address[](1); t[0] = address(tsla);
        uint256[] memory p = new uint256[](1); p[0] = 400 * USD;
        vm.prank(keeper); vm.expectRevert(ElyOracle.OutsideWindow.selector); oracle.recordSettlement(expiry, t, p);
        vm.prank(keeper); vm.expectRevert(ElyOracle.NotExpiry.selector); oracle.recordSettlement(expiry + 1, t, p);
        vm.warp(expiry + 1);
        vm.prank(keeper); oracle.recordSettlement(expiry, t, p);
        vm.prank(keeper); vm.expectRevert(); oracle.recordSettlement(expiry, t, p);
        vm.warp(expiry + 1 weeks + 73 hours);
        vm.prank(keeper); vm.expectRevert(ElyOracle.OutsideWindow.selector); oracle.recordSettlement(expiry + 1 weeks, t, p);
    }

    // ─── Cash options ─────────────────────────────────────────────────────────

    function _write(bool isCall, uint256 strike, uint256 amount, uint256 premium) internal returns (uint256 id) {
        vm.prank(writer); id = opt.write(address(tsla), isCall, strike, uint64(expiry), amount, premium);
    }

    function testCallInTheMoney() public {
        uint256 id = _write(true, 400 * USD, 2 * SH, 10 * USD);
        vm.prank(buyer); opt.buy(id, SH, type(uint256).max);
        _settle(500 * USD);
        vm.prank(buyer); opt.claim(id);
        assertEq(tsla.balanceOf(buyer), 100 * SH + SH / 5); // (500-400)/500 = 0.2 share
        opt.settleWriter(id);
        assertEq(opt.credit(address(tsla), writer), 2 * SH - SH / 5);
        assertEq(opt.credit(address(usdc), writer), 10 * USD - 10 * USD / 100);
        assertEq(opt.credit(address(usdc), fees), 10 * USD / 100);
    }

    function testPutInTheMoneyWriterFirst() public {
        uint256 id = _write(false, 400 * USD, 3 * SH, 5 * USD);
        vm.prank(buyer); opt.buy(id, 2 * SH, type(uint256).max);
        _settle(350 * USD);
        opt.settleWriter(id); // writer settles before the holder claims
        assertEq(opt.credit(address(usdc), writer), 1_200 * USD - 100 * USD + 10 * USD - 10 * USD / 100);
        uint256 b = usdc.balanceOf(buyer);
        vm.prank(buyer); opt.claim(id);
        assertEq(usdc.balanceOf(buyer) - b, 100 * USD);
    }

    function testOutOfTheMoney() public {
        uint256 id = _write(true, 450 * USD, SH, 3 * USD);
        vm.prank(buyer); opt.buy(id, SH, type(uint256).max);
        _settle(420 * USD);
        vm.prank(buyer); opt.claim(id);
        assertEq(tsla.balanceOf(buyer), 100 * SH);
        opt.settleWriter(id);
        assertEq(opt.credit(address(tsla), writer), SH);
    }

    function testVoidRefundsEveryone() public {
        uint256 id = _write(false, 400 * USD, SH, 7 * USD);
        vm.prank(buyer); opt.buy(id, SH, type(uint256).max);
        vm.warp(expiry + 10 hours);
        vm.expectRevert(ElyCashOptions.NotSettled.selector); opt.settleWriter(id);
        vm.warp(expiry + 73 hours);
        (uint8 st,) = opt.status(id); assertEq(st, 3);
        uint256 b = usdc.balanceOf(buyer);
        vm.prank(buyer); opt.claim(id);
        assertEq(usdc.balanceOf(buyer) - b, 7 * USD);
        opt.settleWriter(id);
        assertEq(opt.credit(address(usdc), writer), 400 * USD);
        assertEq(opt.credit(address(usdc), fees), 0);
    }

    function testFuzzCashSolvency(uint64 amount, uint64 sold, uint32 strikeUsd, uint32 settleUsd, bool isCall, bool writerFirst) public {
        amount = uint64(bound(amount, 1, 20 * SH)); sold = uint64(bound(sold, 1, amount));
        uint256 strike = bound(strikeUsd, 1, 3_000) * USD;
        uint256 s = bound(settleUsd, 1, 3_000) * USD;
        // keep settlement inside the oracle band of the pool: set pool to s
        uint256 id = _write(isCall, strike, amount, 2 * USD);
        uint256 half = sold / 2;
        vm.prank(buyer); opt.buy(id, sold - half, type(uint256).max);
        if (half > 0) { vm.prank(alice); opt.buy(id, half, type(uint256).max); }
        vm.prank(writer); opt.cancel(id);
        _settle(s);
        if (writerFirst) opt.settleWriter(id);
        vm.prank(buyer); opt.claim(id);
        if (half > 0) { vm.prank(alice); opt.claim(id); }
        if (!writerFirst) opt.settleWriter(id);
        uint256 credits = opt.credit(address(usdc), writer) + opt.credit(address(usdc), fees);
        assertGe(usdc.balanceOf(address(opt)), credits);
        assertGe(tsla.balanceOf(address(opt)), opt.credit(address(tsla), writer));
        // dust left behind is at most a couple of units
        assertLe(usdc.balanceOf(address(opt)) - credits, 2);
        assertLe(tsla.balanceOf(address(opt)) - opt.credit(address(tsla), writer), 2);
    }

    // ─── Vault ────────────────────────────────────────────────────────────────

    function _vault() internal returns (ElyCallVault v) {
        v = new ElyCallVault(ElyCallVault.Init({
            asset: address(tsla), stable: address(usdc), options: address(opt), oracle: address(oracle),
            owner: owner, keeper: keeper, feeRecipient: fees, perfFeeBps: 1_000,
            minOtmBps: 500, minPremiumBps: 10, writeRatioBps: 10_000, maxPriceAge: 2 hours
        }));
        for (uint256 i; i < 2; i++) { address u = i == 0 ? alice : bob; vm.prank(u); tsla.approve(address(v), type(uint256).max); }
    }

    function _push(uint256 price) internal {
        address[] memory t = new address[](1); t[0] = address(tsla);
        uint256[] memory p = new uint256[](1); p[0] = price;
        vm.prank(keeper); oracle.pushPrices(t, p);
    }

    function testVaultFullCycle() public {
        ElyCallVault v = _vault();
        vm.prank(alice); v.deposit(10 * SH);
        v.processRound();
        vm.prank(alice); v.claim();
        assertEq(v.balanceOf(alice), 10 * SH);

        _push(400 * USD);
        vm.prank(keeper); vm.expectRevert(ElyCallVault.StrikeTooLow.selector); v.startRound(410 * USD, 5 * USD);
        vm.prank(keeper); vm.expectRevert(ElyCallVault.PremiumTooLow.selector); v.startRound(420 * USD, 0.4e6 / 10);
        vm.prank(alice); vm.expectRevert(ElyCallVault.NotKeeper.selector); v.startRound(420 * USD, 5 * USD);
        vm.prank(keeper); uint256 id = v.startRound(420 * USD, 5 * USD);
        expiry = v.roundExpiry();

        // bob deposits mid-round: must not share this round's premium or loss
        vm.prank(bob); v.deposit(10 * SH);
        vm.prank(buyer); opt.buy(id, 4 * SH, type(uint256).max); // 20 USDC premium
        _settle(525 * USD); // ITM: holders get (525-420)/525 = 0.2 share per share -> 0.8 share
        v.closeRound();
        // 20 USDC - 1% options fee = 19.8; vault perf fee 10% -> 17.82 to holders
        assertEq(v.lastRoundPremium(), 17_820_000);
        assertEq(usdc.balanceOf(fees), 1_980_000);
        v.processRound();
        // alice owns 10 - 0.8 = 9.2 shares of stock; bob's 10 shares were priced after the loss
        assertApproxEqAbs(v.totalAssets(), 19.2e8, 2);
        vm.prank(bob); v.claim();
        assertApproxEqRel(v.balanceOf(bob), (10 * SH * 10 * SH) / (92 * SH / 10), 1e12);
        assertEq(v.pendingRewards(bob), 0);
        assertApproxEqAbs(v.pendingRewards(alice), 17_820_000, 2);

        vm.prank(alice); v.requestWithdraw(10 * SH);
        v.processRound();
        uint256 t0 = tsla.balanceOf(alice); uint256 u0 = usdc.balanceOf(alice);
        vm.prank(alice); v.claim();
        assertApproxEqAbs(tsla.balanceOf(alice) - t0, 9.2e8, 2);
        assertApproxEqAbs(usdc.balanceOf(alice) - u0, 17_820_000, 2);
    }

    function testVaultExitWithoutKeeper() public {
        ElyCallVault v = _vault();
        vm.prank(alice); v.deposit(5 * SH);
        v.processRound();
        _push(400 * USD);
        vm.prank(keeper); v.startRound(440 * USD, 2 * USD);
        expiry = v.roundExpiry();
        vm.prank(alice); v.claim();
        vm.prank(alice); v.requestWithdraw(5 * SH);
        vm.expectRevert(); v.closeRound();          // before expiry
        vm.warp(expiry + 73 hours);                  // keeper never posted a settlement price: void
        v.closeRound();
        v.processRound();
        vm.prank(alice); v.claim();
        assertApproxEqAbs(tsla.balanceOf(alice), 100 * SH, 1);
    }

    function testVaultRewardsFollowTransfers() public {
        ElyCallVault v = _vault();
        vm.prank(alice); v.deposit(10 * SH);
        v.processRound();
        vm.prank(alice); v.claim();
        _push(400 * USD);
        vm.prank(keeper); uint256 id = v.startRound(440 * USD, 10 * USD);
        expiry = v.roundExpiry();
        vm.prank(buyer); opt.buy(id, 10 * SH, type(uint256).max);
        vm.prank(alice); v.transfer(bob, 5 * SH);   // half the position changes hands mid-round
        _settle(400 * USD);
        v.closeRound();
        assertApproxEqAbs(v.pendingRewards(alice) + v.pendingRewards(bob), v.lastRoundPremium(), 2);
        assertApproxEqAbs(v.pendingRewards(alice), v.pendingRewards(bob), 2);
    }


    function testFuzzVaultSolvency(uint64 a1, uint64 a2, uint64 sold, uint32 settleUsd, uint64 w1) public {
        ElyCallVault v = _vault();
        a1 = uint64(bound(a1, 1e4, 50 * SH)); a2 = uint64(bound(a2, 1e4, 50 * SH));
        vm.prank(alice); v.deposit(a1);
        v.processRound();
        vm.prank(alice); v.claim();
        _push(400 * USD);
        vm.prank(keeper); uint256 id = v.startRound(440 * USD, 3 * USD);
        expiry = v.roundExpiry();
        sold = uint64(bound(sold, 0, a1));
        if (sold > 0) { vm.prank(buyer); opt.buy(id, sold, type(uint256).max); }
        vm.prank(bob); v.deposit(a2);
        w1 = uint64(bound(w1, 1, v.balanceOf(alice)));
        vm.prank(alice); v.requestWithdraw(w1);
        _settle(bound(settleUsd, 100, 2_000) * USD);
        v.closeRound();
        v.processRound();
        vm.prank(alice); try v.claim() {} catch {} // a 1-unit withdrawal can round to nothing
        vm.prank(bob); v.claim();
        uint256 aliceShares = v.balanceOf(alice); uint256 bobShares = v.balanceOf(bob);
        if (aliceShares > 0) { vm.prank(alice); v.requestWithdraw(aliceShares); }
        vm.prank(bob); v.requestWithdraw(bobShares);
        v.processRound();
        vm.prank(alice); try v.claim() {} catch {}
        vm.prank(bob); v.claim();
        assertEq(v.totalSupply(), 0);
        assertLe(tsla.balanceOf(address(v)), 2);   // everything paid out, dust at most
        assertLe(usdc.balanceOf(address(v)), 2);
    }

    // ─── Buyback ──────────────────────────────────────────────────────────────

    function testBuyback() public {
        KTok chain = new KTok("CHAIN", 18);
        MockQuoter q = new MockQuoter(); q.setRate(5e31); // 50 CHAIN (18 dec) per USDC (6 dec)
        MockRouter r = new MockRouter(chain, usdc, q);
        chain.mint(address(r), 1e30);
        ChainBuyback bb = new ChainBuyback(address(usdc), address(r), address(r), address(q), owner, keeper, 1_000 * USD, 200);
        usdc.mint(address(bb), 5_000 * USD);

        vm.prank(keeper); vm.expectRevert(ChainBuyback.ChainNotSet.selector); bb.buyAndBurn(100 * USD, 1);
        // before launch the owner can still move fees
        vm.prank(owner); bb.sweep(address(usdc), owner, 1_000 * USD);

        IV4Quoter.PoolKey memory k = IV4Quoter.PoolKey(address(usdc), address(chain), 3000, 60, address(0));
        if (address(chain) < address(usdc)) k = IV4Quoter.PoolKey(address(chain), address(usdc), 3000, 60, address(0));
        vm.prank(owner); bb.setChain(address(chain), k);
        vm.prank(owner); vm.expectRevert(ChainBuyback.ChainAlreadySet.selector); bb.setChain(address(chain), k);
        vm.prank(owner); vm.expectRevert(ChainBuyback.Locked.selector); bb.sweep(address(usdc), owner, 1);

        uint256 quoteOut = bb.quote(100 * USD);
        vm.prank(keeper); vm.expectRevert(); bb.buyAndBurn(100 * USD, quoteOut / 2);     // keeper asks too little
        vm.prank(keeper); vm.expectRevert(ChainBuyback.TooMuch.selector); bb.buyAndBurn(2_000 * USD, 1);
        vm.prank(keeper); bb.buyAndBurn(100 * USD, quoteOut * 99 / 100);                 // token has no burn(): goes to dead
        assertEq(chain.balanceOf(bb.DEAD()), quoteOut);
        chain.setBurnable(true);
        uint256 supply = chain.totalSupply();
        vm.prank(keeper); bb.buyAndBurn(100 * USD, quoteOut * 99 / 100);
        assertEq(supply - chain.totalSupply(), quoteOut);
        assertEq(bb.totalBurned(), 2 * quoteOut);
        assertEq(bb.totalSpent(), 200 * USD);
        r.setSkim(500); // router delivers 5% less than promised
        vm.prank(keeper); vm.expectRevert(); bb.buyAndBurn(100 * USD, quoteOut * 99 / 100);
    }
}
