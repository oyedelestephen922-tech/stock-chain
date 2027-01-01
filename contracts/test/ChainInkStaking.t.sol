// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "forge-std/Test.sol";
import {ChainInkStaking} from "../ChainInkStaking.sol";
import {ChainInkFeeSplitter} from "../ChainInkFeeSplitter.sol";

contract STok {
    string public symbol; uint8 public decimals;
    mapping(address => uint256) public balanceOf; mapping(address => mapping(address => uint256)) public allowance;
    constructor(string memory s, uint8 d) { symbol = s; decimals = d; }
    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { balanceOf[msg.sender] -= a; balanceOf[to] += a; return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) { allowance[f][msg.sender] -= a; balanceOf[f] -= a; balanceOf[to] += a; return true; }
}

/// A fee source like ChainInkOptions: credits fees, pays them on withdraw.
contract Source {
    STok usdg; mapping(address => uint256) public c;
    constructor(STok u) { usdg = u; }
    function accrue(address to, uint256 a) external { c[to] += a; }
    function credit(address, address a) external view returns (uint256) { return c[a]; }
    function withdraw(address) external { uint256 a = c[msg.sender]; c[msg.sender] = 0; usdg.transfer(msg.sender, a); }
}

contract ChainInkStakingTest is Test {
    STok usdg; STok ink; ChainInkStaking st; ChainInkFeeSplitter sp; Source src;
    address owner = makeAddr("owner"); address buyback = makeAddr("buyback");
    address alice = makeAddr("alice"); address bob = makeAddr("bob");
    uint256 constant USD = 1e6;

    function setUp() public {
        usdg = new STok("USDG", 6); ink = new STok("INK", 18);
        st = new ChainInkStaking(address(usdg), owner);
        sp = new ChainInkFeeSplitter(address(usdg), address(st), buyback, owner, 5_000);
        src = new Source(usdg);
        usdg.mint(address(src), 1e15);
        vm.startPrank(owner);
        st.setDistributor(address(sp));
        address[] memory s = new address[](1); s[0] = address(src);
        sp.setSources(s);
        vm.stopPrank();
        for (uint256 i; i < 2; i++) { address u = i == 0 ? alice : bob; ink.mint(u, 1_000_000e18); vm.prank(u); ink.approve(address(st), type(uint256).max); }
    }

    function _open() internal { vm.prank(owner); st.setStakeToken(address(ink)); }
    function _fee(uint256 a) internal { src.accrue(address(sp), a); sp.split(); }

    function testSetOnceAndNotReady() public {
        vm.prank(alice); vm.expectRevert(ChainInkStaking.NotReady.selector); st.stake(1);
        vm.prank(alice); vm.expectRevert(ChainInkStaking.NotOwner.selector); st.setStakeToken(address(ink));
        vm.prank(owner); vm.expectRevert(ChainInkStaking.BadParam.selector); st.setStakeToken(address(usdg));
        _open();
        vm.prank(owner); vm.expectRevert(ChainInkStaking.AlreadySet.selector); st.setStakeToken(address(usdg));
        vm.prank(owner); vm.expectRevert(ChainInkStaking.AlreadySet.selector); st.setDistributor(alice);
        vm.prank(alice); vm.expectRevert(ChainInkStaking.NotDistributor.selector); st.notifyRewardAmount(1);
    }

    function testNoStakersAllToBuyback() public {
        _fee(100 * USD);
        assertEq(usdg.balanceOf(buyback), 100 * USD, "before staking opens, every fee goes to the buyback");
        _open();
        _fee(100 * USD);
        assertEq(usdg.balanceOf(buyback), 200 * USD, "open but nobody staking: still all to the buyback");
        assertEq(usdg.balanceOf(address(sp)), 0, "splitter keeps nothing");
    }

    function testHalfToStakersStreamedOverAWeek() public {
        _open();
        vm.prank(alice); st.stake(300e18);
        vm.prank(bob); st.stake(100e18);
        _fee(1_000 * USD);
        assertEq(usdg.balanceOf(buyback), 500 * USD);
        assertEq(usdg.balanceOf(address(st)), 500 * USD);
        vm.warp(block.timestamp + 3.5 days);
        assertApproxEqAbs(st.earned(alice), 187.5e6, 2, "75% of half a week's 500");
        vm.warp(block.timestamp + 10 days);
        assertApproxEqAbs(st.earned(alice), 375e6, 2);
        assertApproxEqAbs(st.earned(bob), 125e6, 2);
        vm.prank(alice); st.exit();
        vm.prank(bob); st.exit();
        assertEq(ink.balanceOf(alice), 1_000_000e18, "stake returned in full");
        assertLe(usdg.balanceOf(alice) + usdg.balanceOf(bob), 500 * USD);
        assertGe(usdg.balanceOf(alice) + usdg.balanceOf(bob), 500 * USD - 4);
    }

    function testLateStakerOnlyEarnsFromWhenTheyJoin() public {
        _open();
        vm.prank(alice); st.stake(100e18);
        _fee(1_400 * USD); // 700 streamed over 7 days = 100/day
        vm.warp(block.timestamp + 6 days);
        vm.prank(bob); st.stake(100e18); // jumps in for the last day
        vm.warp(block.timestamp + 1 days);
        assertApproxEqAbs(st.earned(alice), 650e6, 3, "6 full days + half of the last");
        assertApproxEqAbs(st.earned(bob), 50e6, 3, "only half of one day");
    }

    function testRewardsWhileNobodyStakesRollOver() public {
        _open();
        vm.prank(alice); st.stake(100e18);
        _fee(1_400 * USD);
        vm.warp(block.timestamp + 1 days);
        vm.prank(alice); st.exit(); // ~100 earned, 600 left streaming to nobody
        vm.warp(block.timestamp + 10 days);
        assertApproxEqAbs(usdg.balanceOf(alice), 100e6, 2);
        vm.prank(bob); st.stake(100e18);
        _fee(2 * USD);       // a tiny fee restarts the stream with the 600 queued
        vm.warp(block.timestamp + 8 days);
        assertApproxEqAbs(st.earned(bob), 601e6, 3, "nothing was lost while nobody staked");
    }

    function testSplitterShareAndOwner() public {
        _open();
        vm.prank(alice); st.stake(1e18);
        vm.prank(alice); vm.expectRevert(ChainInkFeeSplitter.NotOwner.selector); sp.setStakerShare(10_000);
        vm.prank(owner); vm.expectRevert(ChainInkFeeSplitter.BadParam.selector); sp.setStakerShare(10_001);
        vm.prank(owner); sp.setStakerShare(2_000);
        _fee(100 * USD);
        assertEq(usdg.balanceOf(address(st)), 20 * USD);
        assertEq(usdg.balanceOf(buyback), 80 * USD);
        assertEq(sp.totalToStakers(), 20 * USD);
        assertEq(usdg.allowance(address(sp), address(st)), 0, "no allowance left behind");
        // a fee sent straight to the splitter (like a vault's performance fee) is split too
        usdg.mint(address(sp), 10 * USD);
        assertEq(sp.pending(), 10 * USD);
        sp.split();
        assertEq(usdg.balanceOf(buyback), 88 * USD);
    }

    function testFuzzSolvent(uint96 a, uint96 b, uint40 f1, uint40 f2, uint32 t1, uint32 t2) public {
        uint256 sa = bound(a, 1e12, 1_000_000e18); uint256 sb = bound(b, 1e12, 1_000_000e18);
        uint256 fee1 = bound(f1, 1, 1e12); uint256 fee2 = bound(f2, 1, 1e12);
        _open();
        vm.prank(alice); st.stake(sa);
        _fee(fee1);
        vm.warp(block.timestamp + bound(t1, 0, 20 days));
        vm.prank(bob); st.stake(sb);
        _fee(fee2);
        vm.warp(block.timestamp + bound(t2, 0, 20 days));
        vm.prank(alice); st.exit();
        vm.warp(block.timestamp + 30 days);
        vm.prank(bob); st.exit();
        uint256 paid = usdg.balanceOf(alice) + usdg.balanceOf(bob);
        assertLe(paid, st.totalRewarded(), "never pays out more than it was given");
        assertEq(usdg.balanceOf(address(st)), st.totalRewarded() - paid, "what is left is exactly the unpaid part");
        assertEq(ink.balanceOf(alice) + ink.balanceOf(bob), 2_000_000e18, "every staked token came back");
    }
}
