// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title ElyOracle
 * @notice Keeper-published stock prices for Elysium, checked against the live Uniswap v4 pool.
 *
 * Elysium has no Chainlink-style stock feeds. A keeper (an off-chain bot) publishes the exchange
 * price of each stock, quoted in USDC per ONE whole share (6 decimals). Every price must sit within
 * `maxDeviationBps` of the mid price of that stock's EQX/USDC Uniswap v4 pool at the moment it is
 * written, so a stolen keeper key cannot publish an arbitrary price.
 *
 * Two kinds of price:
 *  - latest:     refreshed through the week; used to bound vault strikes and shown in the app.
 *  - settlement: one per stock per weekly expiry (Friday 21:00 UTC, after the US close), written once,
 *                within SETTLE_WINDOW after expiry. Options settle on it. If none is written in
 *                time, consumers treat that expiry as void.
 */

interface IStateView {
    function getSlot0(bytes32 poolId) external view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee);
}

interface IERC20Decimals {
    function decimals() external view returns (uint8);
}

contract ElyOracle {
    struct PoolKey {
        address currency0;
        address currency1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    struct Feed {
        bool listed;
        bool stockIsCurrency0;
        uint8 decimals;
        bytes32 poolId;
        uint128 price;      // USDC units per whole share
        uint64 updatedAt;
    }

    /// Friday 1970-01-02 21:00 UTC. Every valid expiry is this plus a whole number of weeks.
    uint256 public constant FRIDAY_ANCHOR = 1 days + 21 hours;
    uint256 public constant SETTLE_WINDOW = 72 hours;
    uint16 public constant MAX_DEVIATION_CAP = 2_000; // 20%

    address public immutable stateView;
    address public immutable usdc;

    address public owner;
    address public pendingOwner;
    address public keeper;
    uint16 public maxDeviationBps;

    mapping(address => Feed) public feeds;
    address[] public tokens;
    /// token => expiry => settlement price (USDC units per whole share); 0 = not recorded
    mapping(address => mapping(uint256 => uint256)) public settlementPrice;

    event Listed(address indexed token, bytes32 poolId, bool stockIsCurrency0, uint8 decimals);
    event PriceUpdated(address indexed token, uint256 price, uint256 poolPrice);
    event SettlementRecorded(address indexed token, uint256 indexed expiry, uint256 price, uint256 poolPrice);
    event KeeperUpdated(address keeper);
    event MaxDeviationUpdated(uint16 bps);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotKeeper();
    error NotListed(address token);
    error BadParam();
    error OutOfBand(address token, uint256 price, uint256 poolPrice);
    error NotExpiry();
    error OutsideWindow();
    error AlreadySet(address token);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyKeeper() {
        if (msg.sender != keeper) revert NotKeeper();
        _;
    }

    constructor(address stateView_, address usdc_, address owner_, address keeper_, uint16 maxDeviationBps_) {
        if (stateView_ == address(0) || usdc_ == address(0) || owner_ == address(0) || keeper_ == address(0)) revert BadParam();
        if (maxDeviationBps_ == 0 || maxDeviationBps_ > MAX_DEVIATION_CAP) revert BadParam();
        stateView = stateView_;
        usdc = usdc_;
        owner = owner_;
        keeper = keeper_;
        maxDeviationBps = maxDeviationBps_;
        emit OwnershipTransferred(address(0), owner_);
        emit KeeperUpdated(keeper_);
        emit MaxDeviationUpdated(maxDeviationBps_);
    }

    // ─── Keeper ───────────────────────────────────────────────────────────────

    function pushPrices(address[] calldata toks, uint256[] calldata prices) external onlyKeeper {
        if (toks.length != prices.length) revert BadParam();
        for (uint256 i = 0; i < toks.length; i++) {
            Feed storage f = _feed(toks[i]);
            uint256 pp = _checked(toks[i], prices[i]);
            f.price = uint128(prices[i]);
            f.updatedAt = uint64(block.timestamp);
            emit PriceUpdated(toks[i], prices[i], pp);
        }
    }

    function recordSettlement(uint256 expiry, address[] calldata toks, uint256[] calldata prices) external onlyKeeper {
        if (toks.length != prices.length) revert BadParam();
        if (!isExpiry(expiry)) revert NotExpiry();
        if (block.timestamp < expiry || block.timestamp > expiry + SETTLE_WINDOW) revert OutsideWindow();
        for (uint256 i = 0; i < toks.length; i++) {
            _feed(toks[i]);
            if (settlementPrice[toks[i]][expiry] != 0) revert AlreadySet(toks[i]);
            uint256 pp = _checked(toks[i], prices[i]);
            settlementPrice[toks[i]][expiry] = prices[i];
            emit SettlementRecorded(toks[i], expiry, prices[i], pp);
        }
    }

    // ─── Views ────────────────────────────────────────────────────────────────

    function isExpiry(uint256 t) public pure returns (bool) {
        return t >= FRIDAY_ANCHOR && (t - FRIDAY_ANCHOR) % 1 weeks == 0;
    }

    /// @notice First valid expiry at or after `t`.
    function nextExpiry(uint256 t) public pure returns (uint256) {
        if (t <= FRIDAY_ANCHOR) return FRIDAY_ANCHOR;
        uint256 weeksSince = (t - FRIDAY_ANCHOR + 1 weeks - 1) / 1 weeks;
        return FRIDAY_ANCHOR + weeksSince * 1 weeks;
    }

    function isListed(address token) external view returns (bool) {
        return feeds[token].listed;
    }

    function latest(address token) external view returns (uint256 price, uint256 updatedAt) {
        Feed storage f = feeds[token];
        return (f.price, f.updatedAt);
    }

    /// @notice Mid price of the token's EQX/USDC v4 pool, in USDC units per whole share.
    function poolPrice(address token) public view returns (uint256) {
        Feed storage f = _feed(token);
        (uint160 sqrtP,,,) = IStateView(stateView).getSlot0(f.poolId);
        if (sqrtP == 0 || sqrtP >= 2 ** 128) revert BadParam();
        uint256 ratioX96 = (uint256(sqrtP) * uint256(sqrtP)) >> 96; // currency1 per currency0, Q96
        if (f.stockIsCurrency0) return (ratioX96 * (10 ** f.decimals)) >> 96;
        return ((10 ** f.decimals) << 96) / ratioX96;
    }

    function tokenCount() external view returns (uint256) {
        return tokens.length;
    }

    // ─── Admin ────────────────────────────────────────────────────────────────

    function list(address token, PoolKey calldata key) external onlyOwner {
        if (token == address(0) || token == usdc) revert BadParam();
        bool c0 = key.currency0 == token && key.currency1 == usdc;
        bool c1 = key.currency1 == token && key.currency0 == usdc;
        if (!c0 && !c1) revert BadParam();
        uint8 dec = IERC20Decimals(token).decimals();
        if (dec > 18) revert BadParam();
        Feed storage f = feeds[token];
        if (!f.listed && f.poolId == bytes32(0)) tokens.push(token);
        f.listed = true;
        f.stockIsCurrency0 = c0;
        f.decimals = dec;
        f.poolId = keccak256(abi.encode(key));
        poolPrice(token); // must be readable
        emit Listed(token, f.poolId, c0, dec);
    }

    function setKeeper(address keeper_) external onlyOwner {
        if (keeper_ == address(0)) revert BadParam();
        keeper = keeper_;
        emit KeeperUpdated(keeper_);
    }

    function setMaxDeviation(uint16 bps) external onlyOwner {
        if (bps == 0 || bps > MAX_DEVIATION_CAP) revert BadParam();
        maxDeviationBps = bps;
        emit MaxDeviationUpdated(bps);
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

    function _feed(address token) internal view returns (Feed storage f) {
        f = feeds[token];
        if (!f.listed) revert NotListed(token);
    }

    function _checked(address token, uint256 price) internal view returns (uint256 pp) {
        if (price == 0 || price > type(uint128).max) revert BadParam();
        pp = poolPrice(token);
        uint256 diff = price > pp ? price - pp : pp - price;
        if (diff * 10_000 > pp * maxDeviationBps) revert OutOfBand(token, price, pp);
    }
}
