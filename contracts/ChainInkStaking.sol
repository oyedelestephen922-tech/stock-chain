// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title ChainInkStaking
 * @notice Stake the ChainInk token, earn USDG from ChainInk's protocol fees.
 *
 *  - The stake token is set once by the owner after it launches, and can never be changed.
 *  - Fees arrive from ChainInkFeeSplitter and are streamed to stakers over 7 days (the well-known
 *    Synthetix StakingRewards design). Streaming stops "just in time" stakers from jumping in right
 *    before a payment and out right after: a payment pays out over a week, pro rata to stake.
 *  - No lock-up: stake, unstake and claim at any time. Nobody, the owner included, can move staked
 *    tokens or earned USDG anywhere but to the staker.
 *  - Rewards that fall in a moment when nobody is staking are not lost: they roll into the next stream.
 *  - All rounding is down, so the contract always holds at least what it owes.
 */

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

contract ChainInkStaking {
    uint256 public constant DURATION = 7 days;
    uint256 internal constant RATE = 1e18;   // rewardRate is scaled by this
    uint256 internal constant ACC = 1e36;    // rewardPerToken is scaled by this

    address public immutable rewardToken;     // USDG
    address public stakeToken;                // the ChainInk token, set once
    address public distributor;               // ChainInkFeeSplitter, set once
    address public owner;
    address public pendingOwner;

    uint256 public totalStaked;
    mapping(address => uint256) public balanceOf;

    uint256 public periodFinish;
    uint256 public rewardRate;                // USDG units per second, x RATE
    uint256 public lastUpdate;
    uint256 public rewardPerTokenStored;      // x ACC
    uint256 public queued;                    // USDG that accrued while nobody was staking
    mapping(address => uint256) public userPaid;
    mapping(address => uint256) public rewards;

    uint256 public totalRewarded;             // USDG notified, all time
    uint256 public totalClaimed;              // USDG paid out, all time

    uint256 private _lock = 1;

    event StakeTokenSet(address indexed token);
    event DistributorSet(address indexed distributor);
    event Staked(address indexed user, uint256 amount);
    event Withdrawn(address indexed user, uint256 amount);
    event RewardPaid(address indexed user, uint256 amount);
    event RewardAdded(uint256 amount, uint256 rate, uint256 periodFinish);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotDistributor();
    error Reentrancy();
    error BadParam();
    error AlreadySet();
    error NotReady();
    error TooMuch();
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

    modifier update(address account) {
        _update(account);
        _;
    }

    constructor(address rewardToken_, address owner_) {
        if (rewardToken_ == address(0) || rewardToken_.code.length == 0 || owner_ == address(0)) revert BadParam();
        rewardToken = rewardToken_;
        owner = owner_;
        emit OwnershipTransferred(address(0), owner_);
    }

    // ─── Views ────────────────────────────────────────────────────────────────

    function lastTimeRewardApplicable() public view returns (uint256) {
        return block.timestamp < periodFinish ? block.timestamp : periodFinish;
    }

    function rewardPerToken() public view returns (uint256) {
        if (totalStaked == 0) return rewardPerTokenStored;
        return rewardPerTokenStored + ((lastTimeRewardApplicable() - lastUpdate) * rewardRate * (ACC / RATE)) / totalStaked;
    }

    /// @notice USDG `account` can claim now.
    function earned(address account) public view returns (uint256) {
        return rewards[account] + (balanceOf[account] * (rewardPerToken() - userPaid[account])) / ACC;
    }

    /// @notice USDG paid out per week at the current rate.
    function rewardForDuration() external view returns (uint256) {
        return (rewardRate * DURATION) / RATE;
    }

    /// @notice True once staking is open and someone is staking (the splitter only pays stakers then).
    function active() external view returns (bool) {
        return stakeToken != address(0) && totalStaked > 0;
    }

    // ─── Stakers ──────────────────────────────────────────────────────────────

    function stake(uint256 amount) external nonReentrant update(msg.sender) {
        if (stakeToken == address(0)) revert NotReady();
        if (amount == 0) revert BadParam();
        uint256 before = IERC20(stakeToken).balanceOf(address(this));
        _call(stakeToken, abi.encodeWithSelector(IERC20.transferFrom.selector, msg.sender, address(this), amount));
        uint256 got = IERC20(stakeToken).balanceOf(address(this)) - before; // credit what really arrived
        if (got == 0) revert TransferFailed();
        totalStaked += got;
        balanceOf[msg.sender] += got;
        emit Staked(msg.sender, got);
    }

    function withdraw(uint256 amount) public nonReentrant update(msg.sender) {
        if (amount == 0 || amount > balanceOf[msg.sender]) revert BadParam();
        totalStaked -= amount;
        balanceOf[msg.sender] -= amount;
        _call(stakeToken, abi.encodeWithSelector(IERC20.transfer.selector, msg.sender, amount));
        emit Withdrawn(msg.sender, amount);
    }

    function getReward() public nonReentrant update(msg.sender) {
        uint256 r = rewards[msg.sender];
        if (r == 0) return;
        rewards[msg.sender] = 0;
        totalClaimed += r;
        _call(rewardToken, abi.encodeWithSelector(IERC20.transfer.selector, msg.sender, r));
        emit RewardPaid(msg.sender, r);
    }

    /// @notice Unstake everything and claim.
    function exit() external {
        uint256 b = balanceOf[msg.sender];
        if (b > 0) withdraw(b);
        getReward();
    }

    // ─── Rewards in ───────────────────────────────────────────────────────────

    /// @notice Pull `amount` USDG from the distributor and stream it, plus anything left, over 7 days.
    function notifyRewardAmount(uint256 amount) external nonReentrant update(address(0)) {
        if (msg.sender != distributor) revert NotDistributor();
        if (amount == 0) revert BadParam();
        uint256 before = IERC20(rewardToken).balanceOf(address(this));
        _call(rewardToken, abi.encodeWithSelector(IERC20.transferFrom.selector, msg.sender, address(this), amount));
        if (IERC20(rewardToken).balanceOf(address(this)) - before != amount) revert TransferFailed();

        uint256 total = amount + queued;
        queued = 0;
        if (block.timestamp < periodFinish) total += ((periodFinish - block.timestamp) * rewardRate) / RATE;
        uint256 rate = (total * RATE) / DURATION;
        // Never promise more than the contract holds beyond what stakers have already earned.
        if ((rate * DURATION) / RATE > IERC20(rewardToken).balanceOf(address(this))) revert TooMuch();
        rewardRate = rate;
        lastUpdate = block.timestamp;
        periodFinish = block.timestamp + DURATION;
        totalRewarded += amount;
        emit RewardAdded(amount, rate, periodFinish);
    }

    // ─── Owner (set once) ─────────────────────────────────────────────────────

    /// @notice One-time: the token people stake. Set after it launches; can never change.
    function setStakeToken(address token) external onlyOwner {
        if (stakeToken != address(0)) revert AlreadySet();
        if (token == address(0) || token == rewardToken || token.code.length == 0) revert BadParam();
        stakeToken = token;
        emit StakeTokenSet(token);
    }

    /// @notice One-time: the fee splitter allowed to add rewards.
    function setDistributor(address d) external onlyOwner {
        if (distributor != address(0)) revert AlreadySet();
        if (d == address(0)) revert BadParam();
        distributor = d;
        emit DistributorSet(d);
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

    // ─── Internals ────────────────────────────────────────────────────────────

    function _update(address account) internal {
        uint256 t = lastTimeRewardApplicable();
        if (totalStaked == 0 && t > lastUpdate) {
            queued += ((t - lastUpdate) * rewardRate) / RATE; // nobody staking: keep it for the next stream
        }
        rewardPerTokenStored = rewardPerToken();
        lastUpdate = t;
        if (account != address(0)) {
            rewards[account] = earned(account);
            userPaid[account] = rewardPerTokenStored;
        }
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
