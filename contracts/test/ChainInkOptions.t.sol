// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "forge-std/Test.sol";
import "../ChainInkOptions.sol";

contract Tok {
    string public symbol; uint8 public decimals; uint256 public totalSupply; uint16 public feeBps;
    mapping(address => uint256) public balanceOf; mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => bool) public frozen;
    constructor(string memory s, uint8 d) { symbol = s; decimals = d; }
    function mint(address to, uint256 a) external { balanceOf[to] += a; totalSupply += a; }
    function setFee(uint16 f) external { feeBps = f; }
    function freeze(address a, bool f) external { frozen[a] = f; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { _t(msg.sender, to, a); return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) { allowance[f][msg.sender] -= a; _t(f, to, a); return true; }
    function _t(address f, address to, uint256 a) internal { require(!frozen[f] && !frozen[to], "frozen"); balanceOf[f] -= a; uint256 fee = a * feeBps / 10000; balanceOf[to] += a - fee; }
}

contract ChainInkOptionsTest is Test {
    ChainInkOptions opt; Tok usdc; Tok tsla; Tok junk;
    address owner = address(0xA11CE); address treasury = address(0x7EA5);
    address writer = address(0xB0B); address buyer = address(0xCAFE); address other = address(0xD00D);
    uint256 constant SH = 1e8;   // 1 share, 8 decimals
    uint256 constant USD = 1e6;  // 1 USDC

    function setUp() public {
        usdc = new Tok("USDC", 6); tsla = new Tok("wTSLAx", 8); junk = new Tok("JUNK", 8);
        opt = new ChainInkOptions(address(usdc), owner, treasury, 100); // 1%
        vm.prank(owner); opt.setListed(address(tsla), true);
        for (uint256 i; i < 3; i++) {
            address u = [writer, buyer, other][i];
            usdc.mint(u, 1_000_000 * USD); tsla.mint(u, 100 * SH);
            vm.startPrank(u); usdc.approve(address(opt), type(uint256).max); tsla.approve(address(opt), type(uint256).max); vm.stopPrank();
        }
    }

    function _write(bool isCall, uint256 strike, uint256 amount, uint256 premium) internal returns (uint256 id) {
        vm.prank(writer);
        id = opt.write(address(tsla), isCall, strike, uint64(block.timestamp + 7 days), amount, premium);
    }

    function testCoveredCallFullLifecycle() public {
        uint256 id = _write(true, 400 * USD, 2 * SH, 10 * USD);
        assertEq(tsla.balanceOf(address(opt)), 2 * SH);
        vm.prank(buyer); opt.buy(id, SH / 2, type(uint256).max);            // 0.5 share
        assertEq(opt.credit(address(usdc), writer), 5 * USD - 5 * USD / 100);
        assertEq(opt.credit(address(usdc), treasury), 5 * USD / 100);
        uint256 b0 = usdc.balanceOf(buyer);
        vm.prank(buyer); opt.exercise(id, SH / 4);                          // pays 100 USDC, gets 0.25 share
        assertEq(b0 - usdc.balanceOf(buyer), 100 * USD);
        assertEq(tsla.balanceOf(buyer), 100 * SH + SH / 4);
        vm.prank(writer); opt.cancel(id);                                   // unsold 1.5 shares back
        assertEq(tsla.balanceOf(address(opt)), SH / 4);
        vm.warp(block.timestamp + 8 days);
        vm.prank(buyer); vm.expectRevert(ChainInkOptions.Expired.selector); opt.exercise(id, SH / 4);
        vm.prank(writer); opt.reclaim(id);
        assertEq(tsla.balanceOf(address(opt)), 0);
        assertEq(tsla.balanceOf(writer), 100 * SH - SH / 4);
        vm.prank(writer); opt.withdraw(address(usdc));
        assertEq(usdc.balanceOf(writer), 1_000_000 * USD + 100 * USD + 5 * USD - 5 * USD / 100);
    }

    function testCashSecuredPutLifecycle() public {
        uint256 id = _write(false, 300 * USD, 3 * SH, 4 * USD);
        assertEq(usdc.balanceOf(address(opt)), 900 * USD);
        vm.prank(buyer); opt.buy(id, 2 * SH, 8 * USD);
        uint256 b0 = usdc.balanceOf(buyer);
        vm.prank(buyer); opt.exercise(id, SH);                              // deliver 1 share, receive 300
        assertEq(usdc.balanceOf(buyer) - b0, 300 * USD);
        assertEq(opt.credit(address(tsla), writer), SH);
        vm.prank(writer); opt.cancel(id);                                   // unsold 1 share -> 300 back
        assertEq(usdc.balanceOf(address(opt)), 300 * USD + 8 * USD);        // 1 outstanding + premium credits
        vm.prank(buyer); opt.exercise(id, SH);                              // still exercisable after cancel
        vm.warp(block.timestamp + 8 days);
        vm.prank(writer); opt.reclaim(id);
        vm.prank(writer); opt.withdraw(address(tsla));
        vm.prank(writer); opt.withdraw(address(usdc));
        vm.prank(treasury); opt.withdraw(address(usdc));
        assertEq(usdc.balanceOf(address(opt)), 0);
        assertEq(tsla.balanceOf(address(opt)), 0);
    }

    function testRoundingNeverUnderCollateralised() public {
        // awkward strike and sizes; many tiny exercises must all be payable
        uint256 id = _write(false, 333_333_333, 7777, 1); // strike 333.333333 USDC, 0.00007777 share
        vm.prank(buyer); opt.buy(id, 7777, type(uint256).max);
        for (uint256 i; i < 7; i++) { vm.prank(buyer); opt.exercise(id, 1111); }
        vm.warp(block.timestamp + 8 days);
        vm.prank(writer); opt.reclaim(id);
        assertEq(usdc.balanceOf(address(opt)), opt.credit(address(usdc), writer) + opt.credit(address(usdc), treasury));
    }

    function testFuzzPut(uint96 strike, uint64 amount, uint64 ex1, uint64 sell) public {
        strike = uint96(bound(strike, 1, 1e10)); amount = uint64(bound(amount, 1, 50 * SH));
        sell = uint64(bound(sell, 1, amount)); ex1 = uint64(bound(ex1, 1, sell));
        uint256 id = _write(false, strike, amount, 1 * USD);
        vm.prank(buyer); opt.buy(id, sell, type(uint256).max);
        vm.prank(buyer); opt.exercise(id, ex1);
        vm.prank(writer); opt.cancel(id);
        if (sell > ex1) { vm.prank(buyer); opt.exercise(id, sell - ex1); }
        vm.warp(block.timestamp + 8 days);
        vm.prank(writer); opt.reclaim(id);
        assertEq(usdc.balanceOf(address(opt)), opt.credit(address(usdc), writer) + opt.credit(address(usdc), treasury));
        assertEq(tsla.balanceOf(address(opt)), opt.credit(address(tsla), writer));
    }

    function testAccessAndGuards() public {
        vm.prank(writer); vm.expectRevert(ChainInkOptions.NotListed.selector);
        opt.write(address(junk), true, 1, uint64(block.timestamp + 2 days), 1, 1);
        vm.prank(writer); vm.expectRevert(ChainInkOptions.BadParam.selector);
        opt.write(address(tsla), true, 1, uint64(block.timestamp + 10 minutes), 1, 1);
        uint256 id = _write(true, 400 * USD, SH, 10 * USD);
        vm.prank(other); vm.expectRevert(ChainInkOptions.NotWriter.selector); opt.cancel(id);
        vm.prank(writer); vm.expectRevert(ChainInkOptions.NotExpired.selector); opt.reclaim(id);
        vm.prank(buyer); vm.expectRevert(ChainInkOptions.Insufficient.selector); opt.buy(id, 2 * SH, type(uint256).max);
        vm.prank(buyer); vm.expectRevert(ChainInkOptions.BadParam.selector); opt.buy(id, SH, 9 * USD); // slippage guard
        vm.prank(other); vm.expectRevert(ChainInkOptions.Insufficient.selector); opt.exercise(id, 1);
        vm.prank(other); vm.expectRevert(ChainInkOptions.NotOwner.selector); opt.setPaused(true);
        vm.prank(owner); vm.expectRevert(ChainInkOptions.BadParam.selector); opt.setFee(201, treasury);
    }

    function testPauseNeverTrapsUsers() public {
        uint256 id = _write(true, 400 * USD, SH, 10 * USD);
        vm.prank(buyer); opt.buy(id, SH / 2, type(uint256).max);
        vm.prank(owner); opt.setPaused(true);
        vm.prank(buyer); vm.expectRevert(ChainInkOptions.IsPaused.selector); opt.buy(id, 1, type(uint256).max);
        vm.prank(buyer); opt.exercise(id, SH / 4);
        vm.prank(writer); opt.cancel(id);
        vm.prank(writer); opt.withdraw(address(usdc));
        vm.prank(owner); opt.setListed(address(tsla), false);  // delisting doesn't trap either
        vm.warp(block.timestamp + 8 days);
        vm.prank(writer); opt.reclaim(id);
    }

    function testFrozenWriterCannotBlockPutExercise() public {
        uint256 id = _write(false, 300 * USD, SH, 4 * USD);
        vm.prank(buyer); opt.buy(id, SH, type(uint256).max);
        tsla.freeze(writer, true);                      // writer can't receive shares
        vm.prank(buyer); opt.exercise(id, SH);          // still works: shares are credited, not pushed
        assertEq(opt.credit(address(tsla), writer), SH);
    }

    function testRejectsFeeOnTransfer() public {
        tsla.setFee(10);
        vm.prank(writer); vm.expectRevert(ChainInkOptions.ExactAmountNotReceived.selector);
        opt.write(address(tsla), true, 1, uint64(block.timestamp + 2 days), SH, 1);
    }

    function testOwnershipTwoStep() public {
        vm.prank(owner); opt.transferOwnership(other);
        assertEq(opt.owner(), owner);
        vm.prank(other); opt.acceptOwnership();
        assertEq(opt.owner(), other);
    }

    function testPaging() public {
        for (uint256 i; i < 5; i++) _write(true, 400 * USD, SH / 10, 1);
        (uint256[] memory ids,) = opt.getOffers(0, 3);
        assertEq(ids.length, 3); assertEq(ids[0], 4); assertEq(ids[2], 2);
        (ids,) = opt.getOffers(2, 10);
        assertEq(ids.length, 2); assertEq(ids[1], 0);
    }
}
