// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Fork tests against Elysium mainnet state:
//   forge test --match-path 'contracts/test/fork/*' --fork-url https://rpc.elysium.kinetiq.xyz
// Uses the real Uniswap v4 PoolManager, StateView, V4Quoter, Universal Router and Permit2, the real
// USDC and the real EQX pools. Skipped automatically when not run on a fork of chain 99901.

import "forge-std/Test.sol";
import {ElyOracle} from "../../ElyOracle.sol";
import {ChainBuyback, IV4Quoter} from "../../ChainBuyback.sol";

interface IPoolManager {
    struct ModifyLiquidityParams { int24 tickLower; int24 tickUpper; int256 liquidityDelta; bytes32 salt; }
    function initialize(IV4Quoter.PoolKey memory key, uint160 sqrtPriceX96) external returns (int24);
    function unlock(bytes calldata data) external returns (bytes memory);
    function modifyLiquidity(IV4Quoter.PoolKey memory key, ModifyLiquidityParams memory params, bytes calldata hookData) external returns (int256, int256);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
}

interface IERC20F {
    function transfer(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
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

/// Adds full-range liquidity to a v4 pool (test helper only).
contract LiquidityHelper {
    IPoolManager immutable pm;
    constructor(IPoolManager pm_) { pm = pm_; }
    function add(IV4Quoter.PoolKey memory key, int256 liquidity) external {
        pm.unlock(abi.encode(key, liquidity));
    }
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(pm));
        (IV4Quoter.PoolKey memory key, int256 liquidity) = abi.decode(data, (IV4Quoter.PoolKey, int256));
        (int256 delta,) = pm.modifyLiquidity(key, IPoolManager.ModifyLiquidityParams(-887220, 887220, liquidity, bytes32(0)), "");
        _pay(key.currency0, int128(delta >> 128));
        _pay(key.currency1, int128(delta));
        return "";
    }
    function _pay(address c, int128 d) internal {
        if (d >= 0) return;
        pm.sync(c);
        IERC20F(c).transfer(address(pm), uint256(uint128(-d)));
        pm.settle();
    }
}

contract ElysiumForkTest is Test {
    address constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65;
    address constant POOL_MANAGER = 0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1;
    address constant STATE_VIEW = 0x27eD73aE0652fdCf71d6793412A7525f32bE9dfE;
    address constant V4_QUOTER = 0x379F556c5a748BD7Cc9baF0F7A344094Ac1814f5;
    address constant ROUTER = 0xA13f7611115752DEB2B13813BDDE16A5073e4b45;
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address constant EQTSLA = 0x7559191F12413d122493Fe43dE6d0B4544C6579F;
    address constant TSLA_HOOK = 0x7f66f32A7DA585A8d59617A84D98414bc2d1bDE3;
    address constant EQNVDA = 0x5CeFf5C7316067b81B537a9aE011d6882f0A558A;
    address constant NVDA_HOOK = 0x005a4e0Cbf74C3f02f112143B3d04f175833bDe3;

    function setUp() public {
        if (block.chainid != 99901) vm.skip(true);
    }

    function testOracleReadsRealEqxPools() public {
        ElyOracle o = new ElyOracle(STATE_VIEW, USDC, address(this), address(this), 1_000);
        o.list(EQTSLA, ElyOracle.PoolKey(EQTSLA, USDC, 0x800000, 50, TSLA_HOOK));
        o.list(EQNVDA, ElyOracle.PoolKey(EQNVDA, USDC, 0x800000, 50, NVDA_HOOK));
        uint256 t = o.poolPrice(EQTSLA);
        uint256 n = o.poolPrice(EQNVDA);
        emit log_named_decimal_uint("TSLA pool price (USDC)", t, 6);
        emit log_named_decimal_uint("NVDA pool price (USDC)", n, 6);
        assertGt(t, 50e6); assertLt(t, 5_000e6);
        assertGt(n, 20e6); assertLt(n, 2_000e6);
        // a price inside the band is accepted, one 15% away is not
        address[] memory a = new address[](1); a[0] = EQTSLA;
        uint256[] memory p = new uint256[](1); p[0] = t * 103 / 100;
        o.pushPrices(a, p);
        p[0] = t * 115 / 100;
        vm.expectRevert();
        o.pushPrices(a, p);
    }

    function testBuybackThroughRealUniswap() public {
        FakeChain chain = new FakeChain();
        bool chainIs0 = address(chain) < USDC;
        IV4Quoter.PoolKey memory key = chainIs0
            ? IV4Quoter.PoolKey(address(chain), USDC, 3000, 60, address(0))
            : IV4Quoter.PoolKey(USDC, address(chain), 3000, 60, address(0));
        // 1 CHAIN = 0.01 USDC. raw ratio currency1/currency0 is 1e-14 (CHAIN first) or 1e14 (USDC first)
        uint160 sqrtP = chainIs0 ? uint160(uint256(1 << 96) / 1e7) : uint160(uint256(1 << 96) * 1e7);
        IPoolManager(POOL_MANAGER).initialize(key, sqrtP);

        LiquidityHelper lh = new LiquidityHelper(IPoolManager(POOL_MANAGER));
        chain.mint(address(lh), 10_000_000e18);
        deal(USDC, address(lh), 50_000e6);
        lh.add(key, 1e17);

        ChainBuyback bb = new ChainBuyback(USDC, PERMIT2, ROUTER, V4_QUOTER, address(this), address(this), 1_000e6, 300);
        deal(USDC, address(bb), 500e6);
        bb.setChain(address(chain), key);

        uint256 q = bb.quote(100e6);
        emit log_named_decimal_uint("quote CHAIN for 100 USDC", q, 18);
        assertGt(q, 9_000e18); // ~10,000 CHAIN minus 0.3% fee and impact
        uint256 supply = chain.totalSupply();
        uint256 got = bb.buyAndBurn(100e6, q * 99 / 100);
        assertEq(got, q);
        assertEq(supply - chain.totalSupply(), got);
        assertEq(IERC20F(USDC).balanceOf(address(bb)), 400e6);
        assertEq(bb.totalBurned(), got);

        vm.expectRevert();
        bb.buyAndBurn(100e6, q * 2); // asks more than the pool gives
    }
}
