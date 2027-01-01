// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "forge-std/Test.sol";
import {ChainInkOracle} from "../ChainInkOracle.sol";
import {ChainInkCashOptions} from "../ChainInkCashOptions.sol";
import {ChainInkCallVault} from "../ChainInkCallVault.sol";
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

contract MockPool {
    address public token0; address public token1; uint160 public sqrtP;
    constructor(address a, address b) { (token0, token1) = a < b ? (a, b) : (b, a); }
    function set(uint160 p) external { sqrtP = p; }
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) { return (sqrtP, 0, 0, 1, 1, 0, true); }
}

contract MockFactory {
    mapping(address => mapping(address => mapping(uint24 => address))) public pools;
    function add(address pool, uint24 fee) external {
        address a = MockPool(pool).token0(); address b = MockPool(pool).token1();
        pools[a][b][fee] = pool; pools[b][a][fee] = pool;
    }
    function getPool(address a, address b, uint24 fee) external view returns (address) { return pools[a][b][fee]; }
}

/// Quotes `rate` CHAIN per stable unit (1e18-scaled) for both the v3 and the v4 quoter interfaces.
contract MockQuoter {
    uint256 public rate;
    bytes public lastPath; uint256 public lastHops;
    function setRate(uint256 r) external { rate = r; }
    function quoteExactInput(bytes memory path, uint256 amountIn) external returns (uint256, uint160[] memory, uint32[] memory, uint256) {
        lastPath = path;
        return ((amountIn * rate) / 1e18, new uint160[](0), new uint32[](0), 0);
    }
    function quoteExactInput(IV4Quoter.QuoteExactParams memory p) external returns (uint256, uint256) {
        lastHops = p.path.length;
        return ((uint256(p.exactAmount) * rate) / 1e18, 0);
    }
}

/// Pays `rate` CHAIN per stable unit. Acts as SwapRouter02 (v3), Universal Router (v4) and Permit2.
contract MockRouter {
    KTok public chain; KTok public usdc; MockQuoter public q; uint256 public skimBps;
    constructor(KTok c, KTok u, MockQuoter q_) { chain = c; usdc = u; q = q_; }
    function setSkim(uint256 b) external { skimBps = b; }
    function _pay(address to, uint256 amountIn) internal returns (uint256 out) {
        usdc.transferFrom(msg.sender, address(this), amountIn);
        out = (amountIn * q.rate()) / 1e18;
        out -= (out * skimBps) / 10_000;
        chain.transfer(to, out);
    }
    function execute(bytes calldata, bytes[] calldata inputs, uint256) external payable {
        (, bytes[] memory params) = abi.decode(inputs[0], (bytes, bytes[]));
        (, uint256 amountIn) = abi.decode(params[1], (address, uint256));
        _pay(msg.sender, amountIn);
    }
    struct V3In { bytes path; address recipient; uint256 amountIn; uint256 amountOutMinimum; }
    function exactInput(V3In calldata p) external payable returns (uint256 out) {
        out = _pay(p.recipient, p.amountIn);
        require(out >= p.amountOutMinimum, "slippage");
    }
    function approve(address, address, uint160, uint48) external {}
}

contract KeeperSystemTest is Test {
    KTok usdc; KTok tsla; MockPool pool; MockFactory factory; ChainInkOracle oracle; ChainInkCashOptions opt;
    address owner = address(0xA11CE); address keeper = address(0xBEE); address fees = address(0xFEE5);
    address writer = address(0xB0B); address buyer = address(0xCAFE); address alice = address(0xA1); address bob = address(0xB2);
    uint256 constant SH = 1e18; uint256 constant USD = 1e6;
    uint256 expiry;

    function setUp() public {
        vm.warp(1_796_000_000); // Dec 2026
        usdc = new KTok("USDG", 6); tsla = new KTok("wTSLAx", 18);
        factory = new MockFactory(); pool = new MockPool(address(tsla), address(usdc)); factory.add(address(pool), 500);
        oracle = new ChainInkOracle(address(factory), address(usdc), owner, keeper, 1_000);
        _setPool(400 * USD);
        vm.prank(owner); vm.expectRevert(ChainInkOracle.BadParam.selector); oracle.list(address(tsla), 3000); // no such pool
        vm.prank(owner); oracle.list(address(tsla), 500);
        opt = new ChainInkCashOptions(address(usdc), address(oracle), owner, fees, 100);
        expiry = oracle.nextExpiry(block.timestamp + 2 days);
        address[5] memory us = [writer, buyer, alice, bob, keeper];
        for (uint256 i; i < 5; i++) {
            usdc.mint(us[i], 1_000_000 * USD); tsla.mint(us[i], 100 * SH);
            vm.startPrank(us[i]); usdc.approve(address(opt), type(uint256).max); tsla.approve(address(opt), type(uint256).max); vm.stopPrank();
        }
    }

    // sqrtPriceX96 for `price` stable units per whole 18-dec token, in whichever order the pool sorts them
    function _setPool(uint256 price) internal {
        uint256 ratioX192 = pool.token0() == address(tsla) ? (price << 192) / SH : (SH << 192) / price;
        pool.set(uint160(_sqrt(ratioX192)));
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
        vm.prank(writer); vm.expectRevert(ChainInkOracle.NotKeeper.selector); oracle.pushPrices(t, p);
    }

    function testOracleSettlementRules() public {
        assertTrue(oracle.isExpiry(expiry));
        assertEq((expiry - 1 days - 21 hours) % 1 weeks, 0);
        address[] memory t = new address[](1); t[0] = address(tsla);
        uint256[] memory p = new uint256[](1); p[0] = 400 * USD;
        vm.prank(keeper); vm.expectRevert(ChainInkOracle.OutsideWindow.selector); oracle.recordSettlement(expiry, t, p);
        vm.prank(keeper); vm.expectRevert(ChainInkOracle.NotExpiry.selector); oracle.recordSettlement(expiry + 1, t, p);
        vm.warp(expiry + 1);
        vm.prank(keeper); oracle.recordSettlement(expiry, t, p);
        vm.prank(keeper); vm.expectRevert(); oracle.recordSettlement(expiry, t, p);
        vm.warp(expiry + 1 weeks + 73 hours);
        vm.prank(keeper); vm.expectRevert(ChainInkOracle.OutsideWindow.selector); oracle.recordSettlement(expiry + 1 weeks, t, p);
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
        vm.expectRevert(ChainInkCashOptions.NotSettled.selector); opt.settleWriter(id);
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

    function _vault() internal returns (ChainInkCallVault v) {
        v = new ChainInkCallVault(ChainInkCallVault.Init({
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
        ChainInkCallVault v = _vault();
        vm.prank(alice); v.deposit(10 * SH);
        v.processRound();
        vm.prank(alice); v.claim();
        assertEq(v.balanceOf(alice), 10 * SH);

        _push(400 * USD);
        vm.prank(keeper); vm.expectRevert(ChainInkCallVault.StrikeTooLow.selector); v.startRound(410 * USD, 5 * USD);
        vm.prank(keeper); vm.expectRevert(ChainInkCallVault.PremiumTooLow.selector); v.startRound(420 * USD, 0.4e6 / 10);
        vm.prank(alice); vm.expectRevert(ChainInkCallVault.NotKeeper.selector); v.startRound(420 * USD, 5 * USD);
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
        assertApproxEqAbs(v.totalAssets(), 19.2e18, 2);
        vm.prank(bob); v.claim();
        assertApproxEqRel(v.balanceOf(bob), (10 * SH * 10 * SH) / (92 * SH / 10), 1e12);
        assertEq(v.pendingRewards(bob), 0);
        assertApproxEqAbs(v.pendingRewards(alice), 17_820_000, 2);

        vm.prank(alice); v.requestWithdraw(10 * SH);
        v.processRound();
        uint256 t0 = tsla.balanceOf(alice); uint256 u0 = usdc.balanceOf(alice);
        vm.prank(alice); v.claim();
        assertApproxEqAbs(tsla.balanceOf(alice) - t0, 9.2e18, 2);
        assertApproxEqAbs(usdc.balanceOf(alice) - u0, 17_820_000, 2);
    }

    function testVaultExitWithoutKeeper() public {
        ChainInkCallVault v = _vault();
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
        ChainInkCallVault v = _vault();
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
        ChainInkCallVault v = _vault();
        a1 = uint64(bound(a1, 1e14, 18 * SH)); a2 = uint64(bound(a2, 1e14, 18 * SH));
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

    function _bb() internal returns (ChainBuyback bb, KTok chain, MockQuoter q, MockRouter r) {
        chain = new KTok("CHAIN", 18);
        q = new MockQuoter(); q.setRate(5e31); // 50 CHAIN (18 dec) per USDG (6 dec)
        r = new MockRouter(chain, usdc, q);
        chain.mint(address(r), 1e30);
        bb = new ChainBuyback(ChainBuyback.Init({
            usdc: address(usdc), permit2: address(r), router: address(r), quoter: address(q),
            swapRouter: address(r), quoterV2: address(q), weth: address(0xEEEE), owner: owner, keeper: keeper,
            maxPerBuy: 1_000 * USD, maxSlippageBps: 200
        }));
        usdc.mint(address(bb), 5_000 * USD);
    }

    function _runBuys(ChainBuyback bb, KTok chain, MockRouter r) internal {
        uint256 quoteOut = bb.quote(100 * USD);
        assertEq(quoteOut, 5_000e18);
        vm.prank(keeper); vm.expectRevert(); bb.buyAndBurn(100 * USD, quoteOut / 2);     // keeper asks too little
        vm.prank(keeper); vm.expectRevert(ChainBuyback.TooMuch.selector); bb.buyAndBurn(2_000 * USD, 1);
        vm.prank(alice); vm.expectRevert(ChainBuyback.NotKeeper.selector); bb.buyAndBurn(100 * USD, quoteOut);
        vm.prank(keeper); bb.buyAndBurn(100 * USD, quoteOut * 99 / 100);                 // token has no burn(): goes to dead
        assertEq(chain.balanceOf(bb.DEAD()), quoteOut);
        assertEq(usdc.allowance(address(bb), address(r)) , 0);                           // no allowance left behind
        chain.setBurnable(true);
        uint256 supply = chain.totalSupply();
        vm.prank(keeper); bb.buyAndBurn(100 * USD, quoteOut * 99 / 100);
        assertEq(supply - chain.totalSupply(), quoteOut);
        assertEq(bb.totalBurned(), 2 * quoteOut);
        assertEq(bb.totalSpent(), 200 * USD);
        assertEq(bb.buyCount(), 2);
        r.setSkim(500); // router delivers 5% less than promised
        vm.prank(keeper); vm.expectRevert(); bb.buyAndBurn(100 * USD, quoteOut * 99 / 100);
    }

    function testBuybackV3MultiHop() public {
        (ChainBuyback bb, KTok chain, MockQuoter q, MockRouter r) = _bb();
        vm.prank(keeper); vm.expectRevert(ChainBuyback.ChainNotSet.selector); bb.buyAndBurn(100 * USD, 1);
        vm.prank(owner); bb.sweep(address(usdc), owner, 1_000 * USD); // before launch the owner can still move fees

        address weth = address(0x4200000000000000000000000000000000000006);
        bytes memory path = abi.encodePacked(address(usdc), uint24(500), weth, uint24(10_000), address(chain));
        vm.prank(alice); vm.expectRevert(ChainBuyback.NotOwner.selector); bb.setChainV3(address(chain), path);
        vm.prank(owner); vm.expectRevert(ChainBuyback.BadRoute.selector); bb.setChainV3(address(chain), abi.encodePacked(weth, uint24(500), address(chain)));
        vm.prank(owner); vm.expectRevert(ChainBuyback.BadRoute.selector); bb.setChainV3(address(chain), abi.encodePacked(address(usdc), uint24(500), weth));
        vm.prank(owner); vm.expectRevert(ChainBuyback.BadRoute.selector); bb.setChainV3(address(chain), abi.encodePacked(address(usdc), uint24(500), address(chain), uint8(1)));
        vm.prank(owner); bb.setChainV3(address(chain), path);
        assertEq(uint8(bb.routeKind()), 1);
        vm.prank(owner); vm.expectRevert(ChainBuyback.ChainAlreadySet.selector); bb.setChainV3(address(chain), path);
        vm.prank(owner); vm.expectRevert(ChainBuyback.Locked.selector); bb.sweep(address(usdc), owner, 1);
        vm.prank(owner); vm.expectRevert(ChainBuyback.Locked.selector); bb.sweep(address(chain), owner, 1);
        _runBuys(bb, chain, r);
        assertEq(q.lastPath(), path);
    }

    function testBuybackV4ThenRouteChange() public {
        (ChainBuyback bb, KTok chain, MockQuoter q, MockRouter r) = _bb();
        IV4Quoter.PathKey[] memory p = new IV4Quoter.PathKey[](2);
        p[0] = IV4Quoter.PathKey(address(0), 500, 10, address(0), "");        // USDG -> ETH
        p[1] = IV4Quoter.PathKey(address(chain), 10_000, 200, address(0), ""); // ETH -> CHAIN
        IV4Quoter.PathKey[] memory bad = new IV4Quoter.PathKey[](1);
        bad[0] = IV4Quoter.PathKey(address(0), 500, 10, address(0), "");
        vm.prank(owner); vm.expectRevert(ChainBuyback.BadRoute.selector); bb.setChainV4(address(chain), bad);
        vm.prank(owner); bb.setChainV4(address(chain), p);
        assertEq(uint8(bb.routeKind()), 2);
        assertEq(bb.v4Path().length, 2);
        _runBuys(bb, chain, r);
        assertEq(q.lastHops(), 2);
        // liquidity moves to a direct v3 pool: the owner can move the route, never the token
        r.setSkim(0);
        vm.prank(owner); bb.setRouteV3(abi.encodePacked(address(usdc), uint24(3000), address(chain)));
        assertEq(uint8(bb.routeKind()), 1);
        assertEq(bb.v4Path().length, 0);
        vm.prank(keeper); bb.buyAndBurn(100 * USD, 4_950e18);
        assertEq(bb.buyCount(), 3);
    }

    function testOracleTokenAsToken0() public {
        // a second listing where the stock sorts first in the pool
        KTok low = new KTok("wLOWx", 18);
        while (address(low) > address(usdc)) low = new KTok("wLOWx", 18);
        MockPool p2 = new MockPool(address(low), address(usdc)); factory.add(address(p2), 500);
        assertEq(p2.token0(), address(low));
        p2.set(uint160(_sqrt((uint256(250 * USD) << 192) / SH)));
        vm.prank(owner); oracle.list(address(low), 500);
        assertApproxEqRel(oracle.poolPrice(address(low)), 250 * USD, 1e12);
        assertApproxEqRel(oracle.poolPrice(address(tsla)), 400 * USD, 1e12);
    }
}
