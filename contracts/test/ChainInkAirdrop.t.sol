// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "forge-std/Test.sol";
import {ChainInkAirdrop} from "../ChainInkAirdrop.sol";

contract ATok {
    mapping(address => uint256) public balanceOf; mapping(address => mapping(address => uint256)) public allowance;
    uint256 public feeBps;
    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function setFee(uint256 b) external { feeBps = b; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { balanceOf[msg.sender] -= a; balanceOf[to] += a; return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        allowance[f][msg.sender] -= a; balanceOf[f] -= a; balanceOf[to] += a - (a * feeBps) / 10_000; return true;
    }
}

contract ChainInkAirdropTest is Test {
    ATok tok; ChainInkAirdrop ad;
    address owner = makeAddr("owner");
    address[4] users;
    uint256[4] amts = [uint256(100e18), 250e18, 1e18, 649e18]; // sums to 1,000e18

    function setUp() public {
        tok = new ATok();
        ad = new ChainInkAirdrop(owner);
        vm.prank(owner); vm.expectRevert(ChainInkAirdrop.NotReady.selector); ad.createRound(bytes32(uint256(1)), 1, uint64(block.timestamp + 2 days));
        vm.prank(makeAddr("x")); vm.expectRevert(ChainInkAirdrop.NotOwner.selector); ad.setToken(address(tok));
        vm.prank(owner); ad.setToken(address(tok));
        vm.prank(owner); vm.expectRevert(ChainInkAirdrop.AlreadySet.selector); ad.setToken(address(this));
        for (uint256 i; i < 4; i++) users[i] = makeAddr(string.concat("u", vm.toString(i)));
        tok.mint(owner, 10_000e18);
        vm.prank(owner); tok.approve(address(ad), type(uint256).max);
    }

    // ── tiny sorted-pair Merkle tree over 4 leaves, matching OpenZeppelin StandardMerkleTree ──
    function _h(bytes32 a, bytes32 b) internal pure returns (bytes32) { return a < b ? keccak256(abi.encodePacked(a, b)) : keccak256(abi.encodePacked(b, a)); }
    function _leaves() internal view returns (bytes32[4] memory l) { for (uint256 i; i < 4; i++) l[i] = ad.leaf(users[i], amts[i]); }
    function _root() internal view returns (bytes32) { bytes32[4] memory l = _leaves(); return _h(_h(l[0], l[1]), _h(l[2], l[3])); }
    function _proof(uint256 i) internal view returns (bytes32[] memory p) {
        bytes32[4] memory l = _leaves(); p = new bytes32[](2);
        p[0] = l[i ^ 1];
        p[1] = i < 2 ? _h(l[2], l[3]) : _h(l[0], l[1]);
    }

    function _create() internal returns (uint256 id, uint64 deadline) {
        deadline = uint64(block.timestamp + 7 days);
        bytes32 root = _root();
        vm.prank(owner); id = ad.createRound(root, 1_000e18, deadline);
    }

    function testFullRound() public {
        (uint256 id, uint64 deadline) = _create();
        bytes32[] memory p1 = _proof(1); bytes32[] memory p2 = _proof(2); address stranger = makeAddr("stranger");
        assertEq(tok.balanceOf(address(ad)), 1_000e18, "fully funded at creation");
        assertTrue(ad.canClaim(id, users[0], amts[0], _proof(0)));
        // anyone can submit, tokens always go to the listed wallet
        vm.prank(users[3]); ad.claim(id, users[0], amts[0], _proof(0));
        assertEq(tok.balanceOf(users[0]), amts[0]);
        vm.prank(users[1]); ad.claim(id, users[1], amts[1], _proof(1));
        assertEq(tok.balanceOf(users[1]), amts[1]);
        // no double claims, no wrong amounts, no strangers
        vm.expectRevert(ChainInkAirdrop.AlreadyClaimed.selector); ad.claim(id, users[1], amts[1], p1);
        vm.expectRevert(ChainInkAirdrop.BadProof.selector); ad.claim(id, users[2], amts[2] + 1, p2);
        vm.expectRevert(ChainInkAirdrop.BadProof.selector); ad.claim(id, stranger, amts[2], p2);
        // owner cannot take tokens while the round is live
        vm.prank(owner); vm.expectRevert(ChainInkAirdrop.RoundLive.selector); ad.reclaim(id, owner);
        vm.warp(deadline + 1);
        vm.expectRevert(ChainInkAirdrop.RoundOver.selector); ad.claim(id, users[2], amts[2], p2);
        vm.prank(users[0]); vm.expectRevert(ChainInkAirdrop.NotOwner.selector); ad.reclaim(id, users[0]);
        uint256 b = tok.balanceOf(owner);
        vm.prank(owner); uint256 back = ad.reclaim(id, owner);
        assertEq(back, amts[2] + amts[3], "exactly the unclaimed part comes back");
        assertEq(tok.balanceOf(owner) - b, back);
        assertEq(tok.balanceOf(address(ad)), 0);
        vm.prank(owner); vm.expectRevert(ChainInkAirdrop.AlreadyReclaimed.selector); ad.reclaim(id, owner);
    }

    function testRoundsAreIsolated() public {
        (uint256 a,) = _create();
        // a second round whose (bad) list promises one wallet more than the round holds
        bytes32 greedy = ad.leaf(users[0], 2_000e18); // computed before any prank
        bytes32 other = ad.leaf(users[1], 1e18);
        bytes32 root2 = _h(greedy, other);
        vm.prank(owner); uint256 b = ad.createRound(root2, 10e18, uint64(block.timestamp + 2 days));
        bytes32[] memory p = new bytes32[](1); p[0] = other;
        vm.expectRevert(ChainInkAirdrop.BadParam.selector); ad.claim(b, users[0], 2_000e18, p);
        // round A's tokens are untouched and still claimable in full
        for (uint256 i; i < 4; i++) ad.claim(a, users[i], amts[i], _proof(i));
        assertEq(tok.balanceOf(address(ad)), 10e18);
    }

    function testCreateChecks() public {
        bytes32 r = _root();
        vm.prank(users[0]); vm.expectRevert(ChainInkAirdrop.NotOwner.selector); ad.createRound(r, 1e18, uint64(block.timestamp + 2 days));
        vm.startPrank(owner);
        vm.expectRevert(ChainInkAirdrop.BadParam.selector); ad.createRound(bytes32(0), 1e18, uint64(block.timestamp + 2 days));
        vm.expectRevert(ChainInkAirdrop.BadParam.selector); ad.createRound(r, 0, uint64(block.timestamp + 2 days));
        vm.expectRevert(ChainInkAirdrop.BadParam.selector); ad.createRound(r, 1e18, uint64(block.timestamp + 1 hours));
        vm.expectRevert(ChainInkAirdrop.BadParam.selector); ad.createRound(r, 1e18, uint64(block.timestamp + 400 days));
        tok.setFee(100);
        vm.expectRevert(ChainInkAirdrop.TransferFailed.selector); ad.createRound(r, 1e18, uint64(block.timestamp + 2 days));
        vm.stopPrank();
        vm.expectRevert(ChainInkAirdrop.NoRound.selector); ad.rounds(5);
        assertFalse(ad.canClaim(5, users[0], 1, new bytes32[](0)));
    }

    function testOwnershipTwoStep() public {
        address n = makeAddr("new");
        vm.prank(owner); ad.transferOwnership(n);
        assertEq(ad.owner(), owner);
        vm.prank(n); ad.acceptOwnership();
        assertEq(ad.owner(), n);
    }
}
