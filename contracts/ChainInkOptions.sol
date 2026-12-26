// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title ChainInkOptions
 * @notice Fully collateralised, physically settled options on tokenized stocks, quoted in a stablecoin.
 *
 * Design goals (Ink, chain 57073):
 *  - No price oracle. Nothing is settled from a price feed; a holder decides to exercise and the
 *    contract swaps assets at the strike. There is no feed to be stale or manipulated.
 *  - Fully collateralised. A call locks the underlying shares; a put locks strike x amount in the
 *    stable. Every exercise is paid out of collateral already held by this contract.
 *  - Decimal-aware. Underlying decimals are read from the token when it is listed (wrapped xStocks use 18),
 *    the stable's decimals are read at deployment (USDG uses 6). Strikes and premiums are quoted in
 *    stable units per ONE whole share.
 *  - Users can always leave. The owner can pause new offers and purchases, list underlyings and set
 *    a capped fee. The owner cannot touch collateral and cannot block exercise, cancel, reclaim or
 *    withdraw.
 *  - Pull payments. Money owed to someone (premium to a writer, strike proceeds, fees) is credited
 *    and withdrawn by its owner, so a frozen or blacklisted address cannot block anyone else.
 *
 * Lifecycle
 *  1. Writer calls `write`: locks collateral, sets strike, expiry, size and premium per share.
 *  2. Buyer calls `buy`: pays premium (plus nothing else) and receives a long position.
 *  3. Holder may `exercise` any time up to and including expiry:
 *       call: pays strike in stable, receives shares;   put: delivers shares, receives strike.
 *  4. After expiry the writer calls `reclaim` to take back whatever collateral was not exercised.
 *     Before expiry the writer can `cancel` the part of the offer nobody bought.
 */

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IERC20Metadata {
    function decimals() external view returns (uint8);
}

contract ChainInkOptions {
    // ─── Types ────────────────────────────────────────────────────────────────
    struct Offer {
        address writer;
        address underlying;
        bool isCall;
        bool cancelled;
        uint64 expiry;
        uint256 strike;          // stable units per 1 whole share
        uint256 premium;         // stable units per 1 whole share
        uint256 amount;          // underlying units written
        uint256 sold;            // underlying units sold to buyers
        uint256 exercised;       // underlying units exercised
        uint256 collateral;      // collateral still held for this offer (underlying for calls, stable for puts)
        bool reclaimed;
    }

    // ─── Constants ────────────────────────────────────────────────────────────
    uint16 public constant MAX_FEE_BPS = 200;            // 2% of premium, hard cap
    uint256 public constant MIN_DURATION = 1 hours;
    uint256 public constant MAX_DURATION = 366 days;

    // ─── Immutable configuration ──────────────────────────────────────────────
    address public immutable stable;
    uint8 public immutable stableDecimals;

    // ─── Admin state ──────────────────────────────────────────────────────────
    address public owner;
    address public pendingOwner;
    address public feeRecipient;
    uint16 public feeBps;
    bool public paused;                                   // blocks write + buy only

    mapping(address => bool) public listed;               // underlying => allowed
    mapping(address => uint8) public underlyingDecimals;  // cached on listing
    address[] public underlyings;

    // ─── Market state ─────────────────────────────────────────────────────────
    Offer[] internal _offers;
    mapping(uint256 => mapping(address => uint256)) public longOf; // offerId => holder => underlying units
    mapping(address => mapping(address => uint256)) public credit; // token => account => withdrawable

    uint256 private _lock = 1;

    // ─── Events ───────────────────────────────────────────────────────────────
    event Written(uint256 indexed id, address indexed writer, address indexed underlying, bool isCall, uint256 strike, uint64 expiry, uint256 amount, uint256 premium);
    event Bought(uint256 indexed id, address indexed buyer, uint256 amount, uint256 premiumPaid, uint256 fee);
    event Exercised(uint256 indexed id, address indexed holder, uint256 amount, uint256 strikeValue);
    event Cancelled(uint256 indexed id, uint256 unsoldAmount, uint256 collateralReturned);
    event Reclaimed(uint256 indexed id, uint256 collateralReturned);
    event Withdrawn(address indexed token, address indexed account, uint256 amount);
    event Listed(address indexed underlying, bool listed, uint8 decimals);
    event FeeUpdated(uint16 feeBps, address feeRecipient);
    event Paused(bool paused);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    // ─── Errors ───────────────────────────────────────────────────────────────
    error NotOwner();
    error Reentrancy();
    error IsPaused();
    error NotListed();
    error BadParam();
    error NotWriter();
    error Expired();
    error NotExpired();
    error Insufficient();
    error TransferFailed();
    error ExactAmountNotReceived();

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

    constructor(address stable_, address owner_, address feeRecipient_, uint16 feeBps_) {
        if (stable_ == address(0) || owner_ == address(0) || feeRecipient_ == address(0)) revert BadParam();
        if (feeBps_ > MAX_FEE_BPS) revert BadParam();
        stable = stable_;
        stableDecimals = IERC20Metadata(stable_).decimals();
        owner = owner_;
        feeRecipient = feeRecipient_;
        feeBps = feeBps_;
        emit OwnershipTransferred(address(0), owner_);
        emit FeeUpdated(feeBps_, feeRecipient_);
    }

    // ─── Writer ───────────────────────────────────────────────────────────────

    /// @notice Lock collateral and list an option for sale.
    /// @param underlying listed stock token
    /// @param isCall true = covered call (locks `amount` shares), false = cash-secured put (locks strike value)
    /// @param strike stable units per 1 whole share
    /// @param expiry unix time; exercise allowed while block.timestamp <= expiry
    /// @param amount underlying units (token decimals)
    /// @param premium stable units per 1 whole share that a buyer pays
    function write(address underlying, bool isCall, uint256 strike, uint64 expiry, uint256 amount, uint256 premium)
        external
        nonReentrant
        returns (uint256 id)
    {
        if (paused) revert IsPaused();
        if (!listed[underlying]) revert NotListed();
        if (strike == 0 || amount == 0) revert BadParam();
        if (expiry < block.timestamp + MIN_DURATION || expiry > block.timestamp + MAX_DURATION) revert BadParam();

        uint256 unit = 10 ** underlyingDecimals[underlying];
        uint256 collateral;
        if (isCall) {
            collateral = amount;
            _pullExact(underlying, msg.sender, collateral);
        } else {
            collateral = _mulDivUp(amount, strike, unit);
            if (collateral == 0) revert BadParam();
            _pullExact(stable, msg.sender, collateral);
        }
        id = _offers.length;
        _offers.push(Offer({
            writer: msg.sender,
            underlying: underlying,
            isCall: isCall,
            cancelled: false,
            expiry: expiry,
            strike: strike,
            premium: premium,
            amount: amount,
            sold: 0,
            exercised: 0,
            collateral: collateral,
            reclaimed: false
        }));
        emit Written(id, msg.sender, underlying, isCall, strike, expiry, amount, premium);
    }

    /// @notice Stop selling the unsold part of an offer and take its collateral back. Sold contracts stay live.
    function cancel(uint256 id) external nonReentrant {
        Offer storage o = _offer(id);
        if (msg.sender != o.writer) revert NotWriter();
        if (o.cancelled || o.reclaimed) revert BadParam();
        o.cancelled = true;

        uint256 unsold = o.amount - o.sold;
        uint256 outstanding = o.sold - o.exercised;
        uint256 keep = o.isCall ? outstanding : _mulDivUp(outstanding, o.strike, 10 ** underlyingDecimals[o.underlying]);
        uint256 refund = o.collateral > keep ? o.collateral - keep : 0;
        o.collateral -= refund;

        if (refund > 0) _push(o.isCall ? o.underlying : stable, o.writer, refund);
        emit Cancelled(id, unsold, refund);
    }

    /// @notice After expiry, return all collateral that was not used by exercises.
    function reclaim(uint256 id) external nonReentrant {
        Offer storage o = _offer(id);
        if (msg.sender != o.writer) revert NotWriter();
        if (block.timestamp <= o.expiry) revert NotExpired();
        if (o.reclaimed) revert BadParam();
        o.reclaimed = true;
        o.cancelled = true;

        uint256 refund = o.collateral;
        o.collateral = 0;
        if (refund > 0) _push(o.isCall ? o.underlying : stable, o.writer, refund);
        emit Reclaimed(id, refund);
    }

    // ─── Buyer ────────────────────────────────────────────────────────────────

    /// @notice Buy `amount` underlying units of an offer. Pays premium in stable; the writer is credited.
    /// @param maxPremium slippage guard: revert if the premium due exceeds this (stable units)
    function buy(uint256 id, uint256 amount, uint256 maxPremium) external nonReentrant {
        if (paused) revert IsPaused();
        Offer storage o = _offer(id);
        if (o.cancelled) revert BadParam();
        if (block.timestamp > o.expiry) revert Expired();
        if (amount == 0 || amount > o.amount - o.sold) revert Insufficient();

        uint256 due = _mulDivUp(amount, o.premium, 10 ** underlyingDecimals[o.underlying]);
        if (due > maxPremium) revert BadParam();
        uint256 fee = (due * feeBps) / 10_000;

        o.sold += amount;
        longOf[id][msg.sender] += amount;

        if (due > 0) {
            _pullExact(stable, msg.sender, due);
            credit[stable][o.writer] += due - fee;
            if (fee > 0) credit[stable][feeRecipient] += fee;
        }
        emit Bought(id, msg.sender, amount, due, fee);
    }

    /// @notice Exercise up to and including expiry.
    ///         Call: pay strike value in stable, receive `amount` shares.
    ///         Put: deliver `amount` shares, receive strike value in stable.
    function exercise(uint256 id, uint256 amount) external nonReentrant {
        Offer storage o = _offer(id);
        if (block.timestamp > o.expiry) revert Expired();
        if (amount == 0 || longOf[id][msg.sender] < amount) revert Insufficient();

        longOf[id][msg.sender] -= amount;
        o.exercised += amount;
        uint256 unit = 10 ** underlyingDecimals[o.underlying];

        uint256 value;
        if (o.isCall) {
            // Holder pays at least the strike value (rounded up), writer is credited.
            value = _mulDivUp(amount, o.strike, unit);
            o.collateral -= amount;
            _pullExact(stable, msg.sender, value);
            credit[stable][o.writer] += value;
            _push(o.underlying, msg.sender, amount);
        } else {
            // Holder receives the strike value rounded down; rounding dust stays with the writer's collateral.
            value = (amount * o.strike) / unit;
            if (value > o.collateral) revert Insufficient(); // unreachable: collateral is rounded up
            o.collateral -= value;
            _pullExact(o.underlying, msg.sender, amount);
            credit[o.underlying][o.writer] += amount;
            _push(stable, msg.sender, value);
        }
        emit Exercised(id, msg.sender, amount, value);
    }

    // ─── Withdraw credits ─────────────────────────────────────────────────────

    function withdraw(address token) external nonReentrant {
        uint256 amt = credit[token][msg.sender];
        if (amt == 0) revert Insufficient();
        credit[token][msg.sender] = 0;
        _push(token, msg.sender, amt);
        emit Withdrawn(token, msg.sender, amt);
    }

    // ─── Views ────────────────────────────────────────────────────────────────

    function offerCount() external view returns (uint256) {
        return _offers.length;
    }

    function getOffer(uint256 id) external view returns (Offer memory) {
        return _offer(id);
    }

    /// @notice Page through offers, newest first. Returns ids and the offers themselves.
    function getOffers(uint256 cursor, uint256 limit) external view returns (uint256[] memory ids, Offer[] memory list) {
        uint256 n = _offers.length;
        if (cursor == 0 || cursor > n) cursor = n;
        uint256 count = limit < cursor ? limit : cursor;
        ids = new uint256[](count);
        list = new Offer[](count);
        for (uint256 i = 0; i < count; i++) {
            uint256 id = cursor - 1 - i;
            ids[i] = id;
            list[i] = _offers[id];
        }
    }

    function underlyingCount() external view returns (uint256) {
        return underlyings.length;
    }

    /// @notice Premium due (stable units) for buying `amount` of offer `id`.
    function quotePremium(uint256 id, uint256 amount) external view returns (uint256 due, uint256 fee) {
        Offer storage o = _offer(id);
        due = _mulDivUp(amount, o.premium, 10 ** underlyingDecimals[o.underlying]);
        fee = (due * feeBps) / 10_000;
    }

    /// @notice Stable units a holder pays (call) or receives (put) to exercise `amount` of offer `id`.
    function quoteExercise(uint256 id, uint256 amount) external view returns (uint256 value) {
        Offer storage o = _offer(id);
        uint256 unit = 10 ** underlyingDecimals[o.underlying];
        value = o.isCall ? _mulDivUp(amount, o.strike, unit) : (amount * o.strike) / unit;
    }

    // ─── Admin ────────────────────────────────────────────────────────────────

    function setListed(address underlying, bool on) external onlyOwner {
        if (underlying == address(0) || underlying == stable) revert BadParam();
        uint8 dec = IERC20Metadata(underlying).decimals();
        if (dec > 18) revert BadParam();
        if (on && !_known(underlying)) underlyings.push(underlying);
        listed[underlying] = on;
        underlyingDecimals[underlying] = dec;
        emit Listed(underlying, on, dec);
    }

    function setFee(uint16 feeBps_, address feeRecipient_) external onlyOwner {
        if (feeBps_ > MAX_FEE_BPS || feeRecipient_ == address(0)) revert BadParam();
        feeBps = feeBps_;
        feeRecipient = feeRecipient_;
        emit FeeUpdated(feeBps_, feeRecipient_);
    }

    function setPaused(bool on) external onlyOwner {
        paused = on;
        emit Paused(on);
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

    function _offer(uint256 id) internal view returns (Offer storage) {
        if (id >= _offers.length) revert BadParam();
        return _offers[id];
    }

    function _known(address u) internal view returns (bool) {
        for (uint256 i = 0; i < underlyings.length; i++) if (underlyings[i] == u) return true;
        return false;
    }

    function _mulDivUp(uint256 a, uint256 b, uint256 d) internal pure returns (uint256) {
        uint256 p = a * b;
        return p == 0 ? 0 : (p - 1) / d + 1;
    }

    /// @dev transferFrom that also checks the contract received exactly `amount` (rejects fee-on-transfer tokens).
    function _pullExact(address token, address from, uint256 amount) internal {
        uint256 before = IERC20(token).balanceOf(address(this));
        _call(token, abi.encodeWithSelector(IERC20.transferFrom.selector, from, address(this), amount));
        if (IERC20(token).balanceOf(address(this)) - before != amount) revert ExactAmountNotReceived();
    }

    function _push(address token, address to, uint256 amount) internal {
        _call(token, abi.encodeWithSelector(IERC20.transfer.selector, to, amount));
    }

    function _call(address token, bytes memory data) private {
        if (token.code.length == 0) revert TransferFailed();
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
