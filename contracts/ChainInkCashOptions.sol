// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title ChainInkCashOptions
 * @notice Fully collateralised, cash-settled weekly options on wrapped xStocks, settled automatically
 *         from the keeper's settlement price in ChainInkOracle.
 *
 *  - Expiries are Fridays 21:00 UTC (after the US close). The keeper records one settlement price
 *    per stock per expiry in ChainInkOracle, checked against the live Uniswap pool.
 *  - Covered call: the writer locks `amount` shares. If S > K, holders receive (S - K) / S shares
 *    per share held: the in-the-money value, paid in the stock itself.
 *  - Cash-secured put: the writer locks strike x amount USDG. If S < K, holders receive (K - S)
 *    USDG per share held.
 *  - Premiums are held in escrow until expiry. On settlement the writer is credited the premium
 *    (less the protocol fee). If no settlement price is recorded within the oracle's window, the
 *    expiry is VOID: holders get their premium back and writers get all their collateral back.
 *  - Nobody has to act at expiry for the math to hold: holders `claim`, writers `settleWriter`,
 *    and both can do so whenever they like after expiry.
 *  - The owner can list stocks (via the oracle), pause new offers and purchases, and set a fee of at
 *    most 2% of premium. The owner cannot move collateral or block claims, cancels or withdrawals.
 */

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IERC20Decimals {
    function decimals() external view returns (uint8);
}

interface IChainInkOracle {
    function isListed(address token) external view returns (bool);
    function isExpiry(uint256 t) external pure returns (bool);
    function settlementPrice(address token, uint256 expiry) external view returns (uint256);
    function SETTLE_WINDOW() external view returns (uint256);
}

contract ChainInkCashOptions {
    struct Offer {
        address writer;
        address underlying;
        bool isCall;
        bool cancelled;
        bool writerSettled;
        uint64 expiry;
        uint256 strike;      // USDG units per whole share
        uint256 premium;     // USDG units per whole share
        uint256 amount;      // underlying units written
        uint256 sold;        // underlying units sold
        uint256 collateral;  // collateral held: shares (call) or USDG (put)
        uint256 escrow;      // premiums paid and not yet released
        uint256 paidOut;     // in-the-money payouts already claimed by holders
    }

    uint16 public constant MAX_FEE_BPS = 200;
    uint256 public constant MIN_LEAD = 1 hours;      // no writing within an hour of expiry
    uint256 public constant MAX_DURATION = 182 days;

    address public immutable stable;
    IChainInkOracle public immutable oracle;

    address public owner;
    address public pendingOwner;
    address public feeRecipient;
    uint16 public feeBps;
    bool public paused;

    Offer[] internal _offers;
    mapping(uint256 => mapping(address => uint256)) public longOf;    // offer => holder => units
    mapping(uint256 => mapping(address => uint256)) public paidOf;    // offer => holder => premium paid
    mapping(address => mapping(address => uint256)) public credit;    // token => account => withdrawable
    mapping(address => uint8) internal _dec;                           // cached underlying decimals

    uint256 private _lock = 1;

    event Written(uint256 indexed id, address indexed writer, address indexed underlying, bool isCall, uint256 strike, uint64 expiry, uint256 amount, uint256 premium);
    event Bought(uint256 indexed id, address indexed buyer, uint256 amount, uint256 premiumPaid);
    event Cancelled(uint256 indexed id, uint256 collateralReturned);
    event Claimed(uint256 indexed id, address indexed holder, uint256 amount, address token, uint256 paid, bool voided);
    event WriterSettled(uint256 indexed id, uint256 collateralReturned, uint256 premiumToWriter, uint256 fee, bool voided);
    event Withdrawn(address indexed token, address indexed account, uint256 amount);
    event FeeUpdated(uint16 feeBps, address feeRecipient);
    event Paused(bool paused);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error Reentrancy();
    error IsPaused();
    error NotListed();
    error BadParam();
    error NotWriter();
    error Expired();
    error NotSettled();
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

    constructor(address stable_, address oracle_, address owner_, address feeRecipient_, uint16 feeBps_) {
        if (stable_ == address(0) || oracle_ == address(0) || owner_ == address(0) || feeRecipient_ == address(0)) revert BadParam();
        if (feeBps_ > MAX_FEE_BPS) revert BadParam();
        stable = stable_;
        oracle = IChainInkOracle(oracle_);
        owner = owner_;
        feeRecipient = feeRecipient_;
        feeBps = feeBps_;
        emit OwnershipTransferred(address(0), owner_);
        emit FeeUpdated(feeBps_, feeRecipient_);
    }

    // ─── Writer ───────────────────────────────────────────────────────────────

    function write(address underlying, bool isCall, uint256 strike, uint64 expiry, uint256 amount, uint256 premium)
        external
        nonReentrant
        returns (uint256 id)
    {
        if (paused) revert IsPaused();
        if (!oracle.isListed(underlying)) revert NotListed();
        if (strike == 0 || amount == 0) revert BadParam();
        if (!oracle.isExpiry(expiry) || expiry < block.timestamp + MIN_LEAD || expiry > block.timestamp + MAX_DURATION) revert BadParam();

        uint256 unit = _cacheUnit(underlying);
        uint256 collateral;
        if (isCall) {
            collateral = amount;
            _pullExact(underlying, msg.sender, amount);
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
            writerSettled: false,
            expiry: expiry,
            strike: strike,
            premium: premium,
            amount: amount,
            sold: 0,
            collateral: collateral,
            escrow: 0,
            paidOut: 0
        }));
        emit Written(id, msg.sender, underlying, isCall, strike, expiry, amount, premium);
    }

    /// @notice Stop selling and take back the collateral for the unsold part. Sold contracts stay live.
    function cancel(uint256 id) external nonReentrant {
        Offer storage o = _offer(id);
        if (msg.sender != o.writer) revert NotWriter();
        if (o.cancelled || o.writerSettled) revert BadParam();
        o.cancelled = true;
        uint256 keep = o.isCall ? o.sold : _mulDivUp(o.sold, o.strike, _unit(o.underlying));
        uint256 refund = o.collateral - keep;
        o.collateral = keep;
        if (refund > 0) _push(o.isCall ? o.underlying : stable, o.writer, refund);
        emit Cancelled(id, refund);
    }

    /// @notice After expiry (once settled or void), credit the writer: leftover collateral plus net premium.
    ///         Anyone may call; funds are only ever credited to the writer.
    function settleWriter(uint256 id) external nonReentrant {
        Offer storage o = _offer(id);
        if (o.writerSettled) revert BadParam();
        (uint256 s, bool voided) = _status(o);
        o.writerSettled = true;
        o.cancelled = true;

        uint256 owed; // collateral owed to holders, rounded up
        if (!voided) {
            if (o.isCall && s > o.strike) owed = _mulDivUp(o.sold, s - o.strike, s);
            else if (!o.isCall && s < o.strike) owed = _mulDivUp(o.sold, o.strike - s, _unit(o.underlying));
        }
        // Holders who already claimed were paid floor(share); the rest of the rounded-up total stays reserved.
        uint256 remaining = owed > o.paidOut ? owed - o.paidOut : 0;
        if (remaining > o.collateral) remaining = o.collateral; // unreachable: payouts are bounded by collateral
        uint256 back = o.collateral - remaining;
        o.collateral = remaining;

        uint256 toWriter;
        uint256 fee;
        if (!voided) {
            uint256 prem = o.escrow;
            o.escrow = 0;
            fee = (prem * feeBps) / 10_000;
            toWriter = prem - fee;
            credit[stable][o.writer] += toWriter;
            if (fee > 0) credit[stable][feeRecipient] += fee;
        }
        if (back > 0) credit[o.isCall ? o.underlying : stable][o.writer] += back;
        emit WriterSettled(id, back, toWriter, fee, voided);
    }

    // ─── Buyer ────────────────────────────────────────────────────────────────

    function buy(uint256 id, uint256 amount, uint256 maxPremium) external nonReentrant {
        if (paused) revert IsPaused();
        Offer storage o = _offer(id);
        if (o.cancelled) revert BadParam();
        if (block.timestamp >= o.expiry) revert Expired();
        if (amount == 0 || amount > o.amount - o.sold) revert Insufficient();
        uint256 due = _mulDivUp(amount, o.premium, _unit(o.underlying));
        if (due > maxPremium) revert BadParam();

        o.sold += amount;
        longOf[id][msg.sender] += amount;
        if (due > 0) {
            _pullExact(stable, msg.sender, due);
            o.escrow += due;
            paidOf[id][msg.sender] += due;
        }
        emit Bought(id, msg.sender, amount, due);
    }

    /// @notice After expiry: receive the in-the-money payout (or the premium back if the expiry was void).
    function claim(uint256 id) external nonReentrant {
        Offer storage o = _offer(id);
        uint256 amt = longOf[id][msg.sender];
        if (amt == 0) revert Insufficient();
        (uint256 s, bool voided) = _status(o);
        longOf[id][msg.sender] = 0;

        address token;
        uint256 pay;
        if (voided) {
            token = stable;
            pay = paidOf[id][msg.sender];
            paidOf[id][msg.sender] = 0;
            o.escrow -= pay;
        } else if (o.isCall) {
            token = o.underlying;
            if (s > o.strike) pay = (amt * (s - o.strike)) / s;
        } else {
            token = stable;
            if (s < o.strike) pay = (amt * (o.strike - s)) / _unit(o.underlying);
        }
        if (!voided && pay > 0) {
            o.collateral -= pay;
            o.paidOut += pay;
        }
        if (pay > 0) _push(token, msg.sender, pay);
        emit Claimed(id, msg.sender, amt, token, pay, voided);
    }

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

    /// @notice 0 = live, 1 = awaiting settlement price, 2 = settled, 3 = void. Settlement price when 2.
    function status(uint256 id) external view returns (uint8 state, uint256 settlement) {
        Offer storage o = _offer(id);
        if (block.timestamp < o.expiry) return (0, 0);
        uint256 s = oracle.settlementPrice(o.underlying, o.expiry);
        if (s != 0) return (2, s);
        if (block.timestamp > uint256(o.expiry) + oracle.SETTLE_WINDOW()) return (3, 0);
        return (1, 0);
    }

    function quotePremium(uint256 id, uint256 amount) external view returns (uint256) {
        Offer storage o = _offer(id);
        return _mulDivUp(amount, o.premium, _unit(o.underlying));
    }

    // ─── Admin ────────────────────────────────────────────────────────────────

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

    function _status(Offer storage o) internal view returns (uint256 s, bool voided) {
        if (block.timestamp < o.expiry) revert NotSettled();
        s = oracle.settlementPrice(o.underlying, o.expiry);
        if (s == 0) {
            if (block.timestamp <= uint256(o.expiry) + oracle.SETTLE_WINDOW()) revert NotSettled();
            voided = true;
        }
    }

    function _offer(uint256 id) internal view returns (Offer storage) {
        if (id >= _offers.length) revert BadParam();
        return _offers[id];
    }

    function _cacheUnit(address token) internal returns (uint256) {
        uint8 d = _dec[token];
        if (d == 0) {
            d = IERC20Decimals(token).decimals();
            if (d == 0 || d > 18) revert BadParam();
            _dec[token] = d;
        }
        return 10 ** d;
    }

    /// @dev Decimals are cached by `write`, so every existing offer's underlying is known.
    function _unit(address token) internal view returns (uint256) {
        return 10 ** _dec[token];
    }

    function _mulDivUp(uint256 a, uint256 b, uint256 d) internal pure returns (uint256) {
        uint256 p = a * b;
        return p == 0 ? 0 : (p - 1) / d + 1;
    }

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
