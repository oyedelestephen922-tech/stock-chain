// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Runs against a fork of live Ink mainnet:  npm run test:fork
// Deploys every ChainInk contract exactly as contracts/deploy-all.mjs does, against the real USDG,
// the real wrapped xStocks and the real Uniswap v3 / v4 contracts, then drives a full week:
// spot swap, physical option, cash option, covered-call vault and a $CHAIN-style buyback.

import "forge-std/Test.sol";
import {ChainInkOptions} from "../../ChainInkOptions.sol";
import {ChainInkOracle} from "../../ChainInkOracle.sol";
import {ChainInkCashOptions} from "../../ChainInkCashOptions.sol";
import {ChainInkCallVault} from "../../ChainInkCallVault.sol";
import {ChainBuyback, IV4Quoter} from "../../ChainBuyback.sol";

interface IERC20F {
    function balanceOf(address) external view returns (uint256);
    function totalSupply() external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
    function decimals() external view returns (uint8);
}

interface ISwapRouter02F {
    struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }
    function exactInputSingle(ExactInputSingleParams calldata) external payable returns (uint256);
}

interface IQuoterV2F {
    struct QuoteExactInputSingleParams { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }
    function quoteExactInputSingle(QuoteExactInputSingleParams memory) external returns (uint256, uint160, uint32, uint256);
}

interface IERC4626F {
    function convertToAssets(uint256) external view returns (uint256);
}


struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }

interface IPoolManager {
    struct ModifyLiquidityParams { int24 tickLower; int24 tickUpper; int256 liquidityDelta; bytes32 salt; }
    function initialize(PoolKey memory key, uint160 sqrtPriceX96) external returns (int24);
    function unlock(bytes calldata data) external returns (bytes memory);
    function modifyLiquidity(PoolKey memory key, ModifyLiquidityParams memory params, bytes calldata hookData) external returns (int256, int256);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
}

contract FakeChain {
    string public symbol = "CHAIN"; uint8 public decimals = 18; uint256 public totalSupply;
    mapping(address => uint256) public balanceOf; mapping(address => mapping(address => uint256)) public allowance;
    function mint(address to, uint256 a) external { balanceOf[to] += a; totalSupply += a; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { balanceOf[msg.sender] -= a; balanceOf[to] += a; return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) { allowance[f][msg.sender] -= a; balanceOf[f] -= a; balanceOf[to] += a; return true; }
    function burn(uint256 a) external { balanceOf[msg.sender] -= a; totalSupply -= a; }
}

/// Adds full-range liquidity to a v4 pool, paying native ETH or ERC-20 (test helper only).
contract LiquidityHelper {
    IPoolManager immutable pm;
    constructor(IPoolManager pm_) { pm = pm_; }
    receive() external payable {}
    function add(PoolKey memory key, int256 liquidity) external { pm.unlock(abi.encode(key, liquidity)); }
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(pm));
        (PoolKey memory key, int256 liquidity) = abi.decode(data, (PoolKey, int256));
        (int256 delta,) = pm.modifyLiquidity(key, IPoolManager.ModifyLiquidityParams(-887220, 887220, liquidity, bytes32(0)), "");
        _pay(key.currency0, int128(delta >> 128));
        _pay(key.currency1, int128(delta));
        return "";
    }
    function _pay(address c, int128 d) internal {
        if (d >= 0) return;
        uint256 amt = uint256(uint128(-d));
        if (c == address(0)) { pm.settle{value: amt}(); return; }
        pm.sync(c);
        IERC20F(c).transfer(address(pm), amt);
        pm.settle();
    }
}

contract InkForkTest is Test {
    address constant USDG = 0xe343167631d89B6Ffc58B88d6b7fB0228795491D;
    address constant FACTORY = 0x640887A9ba3A9C53Ed27D0F7e8246A4F933f3424;
    address constant QUOTER_V2 = 0x96b572D2d880cf2Fa2563651BD23ADE6f5516652;
    address constant SWAP_ROUTER = 0x177778F19E89dD1012BdBe603F144088A95C4B53;
    address constant UR = 0x661E93cca42AfacB172121EF892830cA3b70F08d;
    address constant V4_QUOTER = 0x8928074CA1b241D8Ec02815881c1Af11E8bC5219;
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address constant POOL_MANAGER = 0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32;
    address constant WETH = 0x4200000000000000000000000000000000000006;
    // A real hookit.fun launch on Ink: v4 pool against native ETH with the launchpad's hook.
    address constant LAUNCH_TOKEN = 0x164639422b0Ad96418a84BCFB554A42AE7F33698;
    address constant LAUNCH_HOOK = 0xCc3481b6Dbae518fb710447F8b0c6E67302F3ffF;

    address constant WSPYX = 0xE7E553Cd128F0011777323A0b44a7b96EA1CB540;
    address constant WTSLAX = 0xc3FdBe3A68EE5dE461D30415a8165cf9Aefe1171;
    address constant WPLTRX = 0x4A2df09536F62341C9f946427D16414C04e21342;
    address[3] TOKENS = [WSPYX, WTSLAX, WPLTRX];

    address owner = makeAddr("owner");
    address keeper = makeAddr("keeper");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    ChainBuyback bb; ChainInkOptions options; ChainInkOracle oracle; ChainInkCashOptions cash;
    ChainInkCallVault[3] vaults;

    function setUp() public {
        require(block.chainid == 57073, "run with --fork-url https://rpc-gel.inkonchain.com");
        bb = new ChainBuyback(ChainBuyback.Init({
            usdc: USDG, permit2: PERMIT2, router: UR, quoter: V4_QUOTER, swapRouter: SWAP_ROUTER, quoterV2: QUOTER_V2,
            weth: WETH, owner: owner, keeper: keeper, maxPerBuy: 1_000e6, maxSlippageBps: 300
        }));
        options = new ChainInkOptions(USDG, owner, address(bb), 100);
        oracle = new ChainInkOracle(FACTORY, USDG, owner, keeper, 1_000);
        cash = new ChainInkCashOptions(USDG, address(oracle), owner, address(bb), 100);
        for (uint256 i; i < 3; i++) {
            vaults[i] = new ChainInkCallVault(ChainInkCallVault.Init({
                asset: TOKENS[i], stable: USDG, options: address(cash), oracle: address(oracle),
                owner: owner, keeper: keeper, feeRecipient: address(bb),
                perfFeeBps: 1_000, minOtmBps: 500, minPremiumBps: 10, writeRatioBps: 10_000, maxPriceAge: 2 hours
            }));
            vm.startPrank(owner);
            options.setListed(TOKENS[i], true);
            oracle.list(TOKENS[i], 500);
            vm.stopPrank();
        }
        deal(USDG, alice, 50_000e6);
        deal(USDG, bob, 50_000e6);
    }

    function _quote(address tin, address tout, uint256 amt) internal returns (uint256 out) {
        (out,,,) = IQuoterV2F(QUOTER_V2).quoteExactInputSingle(IQuoterV2F.QuoteExactInputSingleParams(tin, tout, amt, 500, 0));
    }

    /// The app's spot path: QuoterV2 quote, exact approval, SwapRouter02.exactInputSingle.
    function _buy(address who, address token, uint256 usdg) internal returns (uint256 got) {
        uint256 q = _quote(USDG, token, usdg);
        vm.startPrank(who);
        IERC20F(USDG).approve(SWAP_ROUTER, usdg);
        got = ISwapRouter02F(SWAP_ROUTER).exactInputSingle(ISwapRouter02F.ExactInputSingleParams(USDG, token, 500, who, usdg, (q * 995) / 1000, 0));
        vm.stopPrank();
        assertEq(got, q, "swap delivers exactly the quote in the same block");
    }

    function testPoolsPricesAndOracleBand() public {
        for (uint256 i; i < 3; i++) {
            uint256 pp = oracle.poolPrice(TOKENS[i]);
            emit log_named_decimal_uint(string.concat("pool price token ", vm.toString(i)), pp, 6);
            assertGt(pp, 10e6);       // every listed stock trades above $10
            assertLt(pp, 5_000e6);
            // a 1 USDG probe swap through the quoter agrees with the pool mid within 0.5% (fee 0.05% + tick)
            uint256 out = _quote(USDG, TOKENS[i], 1e6);
            uint256 implied = (1e6 * 1e18) / out;
            assertApproxEqRel(implied, pp, 0.005e18);
            // keeper price inside the band is accepted, outside is rejected
            address[] memory t = new address[](1); t[0] = TOKENS[i];
            uint256[] memory p = new uint256[](1); p[0] = (pp * 105) / 100;
            vm.prank(keeper); oracle.pushPrices(t, p);
            p[0] = (pp * 115) / 100;
            vm.prank(keeper); vm.expectRevert(); oracle.pushPrices(t, p);
        }
    }

    function testSpotSwapBothWays() public {
        uint256 got = _buy(alice, WSPYX, 500e6);
        assertGt(got, 0);
        uint256 q = _quote(WSPYX, USDG, got);
        vm.startPrank(alice);
        IERC20F(WSPYX).approve(SWAP_ROUTER, got);
        uint256 back = ISwapRouter02F(SWAP_ROUTER).exactInputSingle(ISwapRouter02F.ExactInputSingleParams(WSPYX, USDG, 500, alice, got, q, 0));
        vm.stopPrank();
        assertGt(back, 495e6); // round trip costs fees + impact, well under 1% at this size
        assertEq(IERC20F(WSPYX).balanceOf(alice), 0);
    }

    function testWrappedTokensAreNonRebasing() public view {
        for (uint256 i; i < 3; i++) {
            assertEq(IERC20F(TOKENS[i]).decimals(), 18);
            assertGe(IERC4626F(TOKENS[i]).convertToAssets(1e18), 1e18); // multiplier only ever grows
        }
    }

    function testPhysicalCoveredCall() public {
        uint256 shares = _buy(alice, WTSLAX, 2_000e6);
        uint256 strike = (oracle.poolPrice(WTSLAX) * 110) / 100;
        vm.startPrank(alice);
        IERC20F(WTSLAX).approve(address(options), shares);
        uint256 id = options.write(WTSLAX, true, strike, uint64(block.timestamp + 7 days), shares, 3e6);
        vm.stopPrank();
        vm.startPrank(bob);
        IERC20F(USDG).approve(address(options), type(uint256).max);
        options.buy(id, shares, type(uint256).max);
        vm.stopPrank();
        assertGt(IERC20F(USDG).balanceOf(address(options)), 0);
        assertEq(IERC20F(WTSLAX).balanceOf(address(options)), shares);
    }

    function testCashOptionsAndVaultWeek() public {
        ChainInkCallVault v = vaults[0]; // wSPYx
        uint256 shares = _buy(alice, WSPYX, 3_000e6);
        vm.startPrank(alice);
        IERC20F(WSPYX).approve(address(v), shares);
        v.deposit(shares);
        vm.stopPrank();
        v.processRound();
        vm.prank(alice); v.claim();
        assertEq(v.balanceOf(alice), shares);

        uint256 pp = oracle.poolPrice(WSPYX);
        address[] memory t = new address[](1); t[0] = WSPYX;
        uint256[] memory p = new uint256[](1); p[0] = pp;
        vm.prank(keeper); oracle.pushPrices(t, p);
        vm.prank(keeper); uint256 id = v.startRound((pp * 108) / 100, (pp * 6) / 1000);

        vm.startPrank(bob);
        IERC20F(USDG).approve(address(cash), type(uint256).max);
        cash.buy(id, shares / 2, type(uint256).max);
        vm.stopPrank();

        uint256 expiry = v.roundExpiry();
        vm.warp(expiry + 1 hours);
        // the pool has not moved on the fork, so the settlement price (= pool price) is out of the money
        p[0] = oracle.poolPrice(WSPYX);
        vm.prank(keeper); oracle.recordSettlement(expiry, t, p);
        v.closeRound();
        assertGt(v.lastRoundPremium(), 0);
        bb.collect(_sources());
        assertGt(IERC20F(USDG).balanceOf(address(bb)), 0, "fees reached the buyback");

        vm.prank(alice); v.requestWithdraw(shares);
        v.processRound();
        uint256 b0 = IERC20F(USDG).balanceOf(alice);
        vm.prank(alice); v.claim();
        assertApproxEqAbs(IERC20F(WSPYX).balanceOf(alice), shares, 2, "OTM: alice keeps every token");
        assertApproxEqAbs(IERC20F(USDG).balanceOf(alice) - b0, v.lastRoundPremium(), 2);
    }

    function _sources() internal view returns (address[] memory s) {
        s = new address[](2); s[0] = address(cash); s[1] = address(options);
    }

    /// The buyback's v3 route against real Uniswap v3 (a stand-in "CHAIN" = wPLTRx, routed USDG -> wPLTRx).
    function testBuybackV3RealRouter() public {
        deal(USDG, address(bb), 300e6);
        vm.prank(owner); bb.setChainV3(WPLTRX, abi.encodePacked(USDG, uint24(500), WPLTRX));
        uint256 q = bb.quote(100e6);
        assertGt(q, 0);
        vm.prank(keeper); uint256 got = bb.buyAndBurn(100e6, (q * 99) / 100);
        assertEq(got, q);
        assertEq(bb.totalBurned(), got);
        assertEq(IERC20F(WPLTRX).balanceOf(address(bb)), 0, "nothing bought is kept");
        assertEq(bb.totalSpent(), 100e6);
        assertEq(IERC20F(USDG).balanceOf(address(bb)), 200e6);
    }

    function _sqrt(uint256 x) internal pure returns (uint256 z) { z = x; uint256 y = (x + 1) / 2; while (y < z) { z = y; y = (x / y + y) / 2; } }

    /// $CHAIN-style launch: CHAIN only trades against ETH on Uniswap v4. The buyback routes
    /// USDG -> ETH -> CHAIN through Ink's real PoolManager, V4Quoter, Universal Router and Permit2.
    function testBuybackV4TwoHopThroughEth() public {
        FakeChain chain = new FakeChain();
        PoolKey memory ethUsdg = PoolKey(address(0), USDG, 3000, 60, address(0));            // ETH is currency0
        PoolKey memory ethChain = PoolKey(address(0), address(chain), 3000, 60, address(0));
        IPoolManager(POOL_MANAGER).initialize(ethUsdg, uint160(_sqrt((uint256(3000e6) << 192) / 1e18)));   // 1 ETH = 3,000 USDG
        IPoolManager(POOL_MANAGER).initialize(ethChain, uint160(_sqrt(uint256(300_000) << 192)));        // 1 ETH = 300,000 CHAIN
        LiquidityHelper lh = new LiquidityHelper(IPoolManager(POOL_MANAGER));
        vm.deal(address(lh), 100 ether);
        deal(USDG, address(lh), 200_000e6);
        chain.mint(address(lh), 20_000_000e18);
        lh.add(ethUsdg, 1.6e15);
        lh.add(ethChain, 1.6e22);

        deal(USDG, address(bb), 300e6);
        IV4Quoter.PathKey[] memory path = new IV4Quoter.PathKey[](2);
        path[0] = IV4Quoter.PathKey(address(0), 3000, 60, address(0), "");
        path[1] = IV4Quoter.PathKey(address(chain), 3000, 60, address(0), "");
        vm.prank(owner); bb.setChainV4(address(chain), path);

        uint256 q = bb.quote(100e6);
        emit log_named_decimal_uint("CHAIN quoted for 100 USDG via ETH", q, 18);
        assertGt(q, 9_800e18); // ~10,000 CHAIN minus two 0.3% fees and a little impact
        assertLt(q, 10_000e18);
        uint256 supply = chain.totalSupply();
        vm.prank(keeper); uint256 got = bb.buyAndBurn(100e6, (q * 99) / 100);
        assertEq(got, q, "the router delivers exactly the quote");
        assertEq(supply - chain.totalSupply(), got, "every CHAIN bought is burned");
        assertEq(IERC20F(USDG).balanceOf(address(bb)), 200e6);
        assertEq(address(bb).balance, 0, "no ETH left behind");
        vm.prank(keeper); vm.expectRevert(); bb.buyAndBurn(100e6, q * 2);
    }

    /// A launchpad token that only trades against ETH on v4 (with a hook), while USDG only reaches ETH on
    /// v3: USDG -> WETH on v3, unwrap, ETH -> token on v4, through Ink's real routers and the real pools.
    function testBuybackV3ThenV4RealLaunchpadToken() public {
        deal(USDG, address(bb), 300e6);
        IV4Quoter.PathKey[] memory v4 = new IV4Quoter.PathKey[](1);
        v4[0] = IV4Quoter.PathKey(LAUNCH_TOKEN, 0, 60, LAUNCH_HOOK, "");
        bytes memory v3 = abi.encodePacked(USDG, uint24(10000), WETH);

        vm.prank(owner); vm.expectRevert(ChainBuyback.BadRoute.selector);
        bb.setChainV3ThenV4(LAUNCH_TOKEN, abi.encodePacked(USDG, uint24(10000), WPLTRX), v4); // must end at WETH
        vm.prank(owner); bb.setChainV3ThenV4(LAUNCH_TOKEN, v3, v4);
        assertEq(uint256(bb.routeKind()), uint256(ChainBuyback.Kind.V3ThenV4));

        uint256 q = bb.quote(10e6);
        emit log_named_decimal_uint("tokens quoted for 10 USDG via v3 WETH + v4 ETH", q, 18);
        assertGt(q, 0);
        uint256 supply = IERC20F(LAUNCH_TOKEN).totalSupply();
        uint256 dead = IERC20F(LAUNCH_TOKEN).balanceOf(0x000000000000000000000000000000000000dEaD);
        vm.prank(keeper); uint256 got = bb.buyAndBurn(10e6, (q * 99) / 100);
        assertEq(got, q, "the routers deliver exactly the quote");
        uint256 burned = (supply - IERC20F(LAUNCH_TOKEN).totalSupply()) + (IERC20F(LAUNCH_TOKEN).balanceOf(0x000000000000000000000000000000000000dEaD) - dead);
        assertEq(burned, got, "every token bought is burned");
        assertEq(IERC20F(LAUNCH_TOKEN).balanceOf(address(bb)), 0);
        assertEq(IERC20F(WETH).balanceOf(address(bb)), 0, "no WETH left behind");
        assertEq(address(bb).balance, 0, "no ETH left behind");
        assertEq(IERC20F(USDG).balanceOf(address(bb)), 290e6);
        vm.prank(keeper); vm.expectRevert(); bb.buyAndBurn(10e6, q * 2);
        vm.expectRevert(ChainBuyback.BadParam.selector);
        (bool ok,) = address(bb).call{value: 1}(""); ok; // only WETH may send ETH
    }

    /// The route token:set picks on Ink today: USDG -> USDC (v4, hooked dynamic fee) -> ETH (v4 0.035%)
    /// -> a real hookit.fun token (v4 with the launchpad hook). All real pools, all through the Universal Router.
    function testBuybackV4RealThreeHopViaUsdc() public {
        address usdc = 0x2D270e6886d130D724215A266106e6832161EAEd;
        deal(USDG, address(bb), 300e6);
        IV4Quoter.PathKey[] memory path = new IV4Quoter.PathKey[](3);
        path[0] = IV4Quoter.PathKey(usdc, 0x800000, 1, 0xe449E013004DB4a5681E9622ca10c5Ba0eA610cc, "");
        path[1] = IV4Quoter.PathKey(address(0), 350, 5, address(0), "");
        path[2] = IV4Quoter.PathKey(LAUNCH_TOKEN, 0, 60, LAUNCH_HOOK, "");
        vm.prank(owner); bb.setChainV4(LAUNCH_TOKEN, path);
        uint256 q = bb.quote(50e6);
        emit log_named_decimal_uint("tokens quoted for 50 USDG via USDC and ETH", q, 18);
        uint256 supply = IERC20F(LAUNCH_TOKEN).totalSupply();
        uint256 dead = IERC20F(LAUNCH_TOKEN).balanceOf(0x000000000000000000000000000000000000dEaD);
        vm.prank(keeper); uint256 got = bb.buyAndBurn(50e6, (q * 99) / 100);
        assertEq(got, q, "the router delivers exactly the quote");
        uint256 burned = (supply - IERC20F(LAUNCH_TOKEN).totalSupply()) + (IERC20F(LAUNCH_TOKEN).balanceOf(0x000000000000000000000000000000000000dEaD) - dead);
        assertEq(burned, got, "every token bought is burned");
        assertEq(IERC20F(usdc).balanceOf(address(bb)), 0, "no USDC left behind");
        assertEq(address(bb).balance, 0, "no ETH left behind");
        assertEq(IERC20F(USDG).balanceOf(address(bb)), 250e6);
    }
}
