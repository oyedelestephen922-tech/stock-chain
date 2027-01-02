// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title ChainInkFeeSplitter
 * @notice Every ChainInk protocol fee (USDG) comes here and is split between stakers and the buyback.
 *
 *  - Fee sources: the two options contracts credit their fee here (this contract pulls it), and the
 *    covered-call vaults send their performance fee here directly.
 *  - `split()` (anyone may call; the keeper does it every run) pulls the credited fees and sends
 *    `stakerShareBps` of everything it holds to ChainInkStaking, streamed to stakers over 7 days,
 *    and the rest to ChainBuyback. While nobody is staking, everything goes to the buyback.
 *  - It keeps nothing: after `split()` its USDG balance is zero.
 *  - The owner can change the stakers' share (0–100%) and the list of fee sources. It cannot send
 *    fees anywhere except the staking and buyback contracts fixed at deployment.
 */

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IFeeSource {
    function withdraw(address token) external;
    function credit(address token, address account) external view returns (uint256);
}

interface IStaking {
    function active() external view returns (bool);
    function notifyRewardAmount(uint256 amount) external;
}

contract ChainInkFeeSplitter {
    uint16 public constant MAX_BPS = 10_000;

    address public immutable usdc;      // the fee stablecoin (USDG on Ink)
    address public immutable staking;   // ChainInkStaking
    address public immutable buyback;   // ChainBuyback
    address public owner;
    address public pendingOwner;

    uint16 public stakerShareBps;
    address[] internal _sources;

    uint256 public totalToStakers;
    uint256 public totalToBuyback;

    uint256 private _lock = 1;

    event Split(uint256 toStakers, uint256 toBuyback);
    event ShareUpdated(uint16 stakerShareBps);
    event SourcesUpdated(address[] sources);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error Reentrancy();
    error BadParam();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address usdc_, address staking_, address buyback_, address owner_, uint16 stakerShareBps_) {
        if (usdc_ == address(0) || staking_ == address(0) || buyback_ == address(0) || owner_ == address(0)) revert BadParam();
        if (stakerShareBps_ > MAX_BPS) revert BadParam();
        usdc = usdc_;
        staking = staking_;
        buyback = buyback_;
        owner = owner_;
        stakerShareBps = stakerShareBps_;
        emit OwnershipTransferred(address(0), owner_);
        emit ShareUpdated(stakerShareBps_);
    }

    function sources() external view returns (address[] memory) {
        return _sources;
    }

    /// @notice USDG waiting to be split: held here plus credited by the sources.
    function pending() external view returns (uint256 amount) {
        amount = IERC20(usdc).balanceOf(address(this));
        for (uint256 i = 0; i < _sources.length; i++) amount += IFeeSource(_sources[i]).credit(usdc, address(this));
    }

    /// @notice Pull credited fees and split everything held between stakers and the buyback.
    function split() external nonReentrant returns (uint256 toStakers, uint256 toBuyback) {
        for (uint256 i = 0; i < _sources.length; i++) {
            if (IFeeSource(_sources[i]).credit(usdc, address(this)) > 0) IFeeSource(_sources[i]).withdraw(usdc);
        }
        uint256 bal = IERC20(usdc).balanceOf(address(this));
        if (bal == 0) return (0, 0);
        if (stakerShareBps > 0 && IStaking(staking).active()) toStakers = (bal * stakerShareBps) / MAX_BPS;
        if (toStakers > 0) {
            _call(abi.encodeWithSelector(IERC20.approve.selector, staking, toStakers));
            // Pulls exactly toStakers. If staking refuses for any reason, fees still reach the buyback.
            try IStaking(staking).notifyRewardAmount(toStakers) {} catch { toStakers = 0; }
            _call(abi.encodeWithSelector(IERC20.approve.selector, staking, 0));
        }
        toBuyback = IERC20(usdc).balanceOf(address(this));
        if (toBuyback > 0) _call(abi.encodeWithSelector(IERC20.transfer.selector, buyback, toBuyback));
        totalToStakers += toStakers;
        totalToBuyback += toBuyback;
        emit Split(toStakers, toBuyback);
    }

    function setStakerShare(uint16 bps) external onlyOwner {
        if (bps > MAX_BPS) revert BadParam();
        stakerShareBps = bps;
        emit ShareUpdated(bps);
    }

    function setSources(address[] calldata s) external onlyOwner {
        for (uint256 i = 0; i < s.length; i++) if (s[i] == address(0) || s[i].code.length == 0) revert BadParam();
        _sources = s;
        emit SourcesUpdated(s);
    }

    function transferOwnership(address to) external onlyOwner {
        pendingOwner = to;
        emit OwnershipTransferStarted(owner, to);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    function _call(bytes memory data) private {
        (bool ok, bytes memory ret) = usdc.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
