// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title ChainInkCallVault
 * @notice Covered-call vault for one wrapped xStock. Holders deposit the token; each week the
 *         keeper writes a cash-settled covered call on ChainInkCashOptions with the vault's shares, and the
 *         USDG premium is paid out to vault holders.
 *
 * How it stays fair and safe
 *  - Epochs. Deposits and withdrawals are queued and processed between rounds (`processRound`), at a
 *    share price that already reflects the last round's result. Nobody can dodge a loss or skim a gain
 *    by timing a deposit or withdrawal around settlement.
 *  - Bounded keeper. The keeper only chooses strike and premium, and the contract enforces that the
 *    strike is at least `minOtmBps` above the oracle price, the premium is at least `minPremiumBps` of
 *    the strike, and the oracle price is fresh. It cannot write in-the-money calls or give options away.
 *  - No keeper needed to exit. `closeRound` and `processRound` are permissionless. If the keeper
 *    disappears, holders can still close the last round after expiry (settled or void) and withdraw.
 *  - Accounting in stock. Vault shares are a claim on the stock held. Premiums are USDG and are paid
 *    out per share as they arrive, so the vault never needs an oracle to value itself.
 *  - The owner can change the keeper and the bounds within hard caps, and set a performance fee of at
 *    most 20% of premium. The owner cannot move deposits.
 */

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IERC20Meta {
    function decimals() external view returns (uint8);
    function symbol() external view returns (string memory);
}

interface IOracle {
    function latest(address token) external view returns (uint256 price, uint256 updatedAt);
    function nextExpiry(uint256 t) external pure returns (uint256);
}

interface ICashOptions {
    struct Offer {
        address writer;
        address underlying;
        bool isCall;
        bool cancelled;
        bool writerSettled;
        uint64 expiry;
        uint256 strike;
        uint256 premium;
        uint256 amount;
        uint256 sold;
        uint256 collateral;
        uint256 escrow;
        uint256 paidOut;
    }

    function write(address underlying, bool isCall, uint256 strike, uint64 expiry, uint256 amount, uint256 premium) external returns (uint256);
    function settleWriter(uint256 id) external;
    function withdraw(address token) external;
    function credit(address token, address account) external view returns (uint256);
    function getOffer(uint256 id) external view returns (Offer memory);
}

contract ChainInkCallVault {
    // ─── ERC-20 share token ───────────────────────────────────────────────────
    string public name;
    string public symbol;
    uint8 public immutable decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    // ─── Configuration ────────────────────────────────────────────────────────
    uint16 public constant MAX_PERF_FEE_BPS = 2_000;  // 20% of premium
    uint16 public constant MIN_OTM_FLOOR_BPS = 200;   // strikes always >= 2% above the oracle price
    uint256 public constant VIRTUAL_SHARES = 1;       // with the +1 asset below: makes share-inflation attacks unprofitable
    uint256 public constant MIN_ROUND_LEAD = 1 days;  // a round always runs at least a day
    uint256 internal constant ACC = 1e30;             // premium accumulator precision (18-decimal stocks)

    IERC20 public immutable asset;
    IERC20 public immutable stable;
    ICashOptions public immutable options;
    IOracle public immutable oracle;

    address public owner;
    address public pendingOwner;
    address public keeper;
    address public feeRecipient;
    uint16 public perfFeeBps;
    uint16 public minOtmBps;        // strike >= price * (1 + minOtmBps)
    uint16 public minPremiumBps;    // premium per share >= strike * minPremiumBps
    uint16 public writeRatioBps;    // share of the vault written each round
    uint32 public maxPriceAge;      // oracle freshness required to start a round

    // ─── Rounds ───────────────────────────────────────────────────────────────
    uint256 public epoch;
    bool public roundActive;
    bool public needsProcess;       // a round closed; queues must be processed before the next one
    uint256 public activeOffer;
    uint64 public roundExpiry;
    uint256 public lastRoundPremium;   // net USDG paid to holders by the last closed round
    uint256 public lastRoundStrike;
    uint256 public lastRoundWritten;

    // ─── Queues ───────────────────────────────────────────────────────────────
    struct Request {
        uint128 amount;   // assets for deposits, shares for withdrawals
        uint64 epoch;
        uint256 accSnap;  // reward index when the shares entered escrow (withdrawals only)
    }

    mapping(address => Request) public depositReq;
    mapping(address => Request) public withdrawReq;
    uint256 public pendingDeposits;       // assets waiting for the next processRound
    uint256 public pendingWithdrawShares; // shares in escrow waiting for the next processRound
    uint256 public reservedAssets;        // assets owed to processed, unclaimed withdrawals

    // per processed epoch
    mapping(uint256 => uint256) public depAssets;   // assets deposited in epoch
    mapping(uint256 => uint256) public depShares;   // shares minted for them
    mapping(uint256 => uint256) public wdShares;    // shares withdrawn in epoch
    mapping(uint256 => uint256) public wdAssets;    // assets reserved for them
    mapping(uint256 => uint256) public accAtProcess;

    // ─── USDG premium distribution ────────────────────────────────────────────
    uint256 public accPerShare;                      // ACC-scaled (1e30) USDG per share unit
    mapping(address => uint256) public accPaid;
    mapping(address => uint256) public rewards;      // claimable USDG

    uint256 private _lock = 1;

    event Deposited(address indexed user, uint256 assets, uint256 epoch);
    event DepositCancelled(address indexed user, uint256 assets);
    event WithdrawRequested(address indexed user, uint256 shares, uint256 epoch);
    event Claimed(address indexed user, uint256 shares, uint256 assets, uint256 usdc);
    event RoundStarted(uint256 indexed epoch, uint256 offerId, uint256 strike, uint256 premium, uint64 expiry, uint256 amount);
    event RoundClosed(uint256 indexed epoch, uint256 offerId, uint256 assetsBack, uint256 premiumNet, uint256 fee);
    event Processed(uint256 indexed epoch, uint256 assets, uint256 supply, uint256 depositsIn, uint256 sharesMinted, uint256 sharesBurned, uint256 assetsOut);
    event ParamsUpdated(uint16 minOtmBps, uint16 minPremiumBps, uint16 writeRatioBps, uint32 maxPriceAge);
    event FeeUpdated(uint16 perfFeeBps, address feeRecipient);
    event KeeperUpdated(address keeper);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotKeeper();
    error Reentrancy();
    error BadParam();
    error RoundIsActive();
    error MustProcess();
    error NothingToDo();
    error StalePrice();
    error StrikeTooLow();
    error PremiumTooLow();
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

    struct Init {
        address asset;
        address stable;
        address options;
        address oracle;
        address owner;
        address keeper;
        address feeRecipient;
        uint16 perfFeeBps;
        uint16 minOtmBps;
        uint16 minPremiumBps;
        uint16 writeRatioBps;
        uint32 maxPriceAge;
    }

    constructor(Init memory p) {
        if (p.asset == address(0) || p.stable == address(0) || p.options == address(0) || p.oracle == address(0)) revert BadParam();
        if (p.owner == address(0) || p.keeper == address(0) || p.feeRecipient == address(0)) revert BadParam();
        asset = IERC20(p.asset);
        stable = IERC20(p.stable);
        options = ICashOptions(p.options);
        oracle = IOracle(p.oracle);
        decimals = IERC20Meta(p.asset).decimals();
        string memory sym = IERC20Meta(p.asset).symbol();
        name = string.concat("ChainInk Covered Call ", sym);
        symbol = string.concat("cc", sym);
        owner = p.owner;
        keeper = p.keeper;
        _setFee(p.perfFeeBps, p.feeRecipient);
        _setParams(p.minOtmBps, p.minPremiumBps, p.writeRatioBps, p.maxPriceAge);
        emit OwnershipTransferred(address(0), p.owner);
        emit KeeperUpdated(p.keeper);
    }

    // ─── Users ────────────────────────────────────────────────────────────────

    /// @notice Queue a deposit. Shares are issued at the next processRound and can then be claimed.
    function deposit(uint256 assets) external nonReentrant {
        if (assets == 0) revert BadParam();
        _settleProcessed(msg.sender);
        _pullExact(address(asset), msg.sender, assets);
        Request storage r = depositReq[msg.sender];
        r.amount += uint128(assets);
        r.epoch = uint64(epoch);
        pendingDeposits += assets;
        emit Deposited(msg.sender, assets, epoch);
    }

    /// @notice Take back a deposit that has not been processed yet.
    function cancelDeposit() external nonReentrant {
        Request storage r = depositReq[msg.sender];
        if (r.amount == 0 || r.epoch != epoch) revert NothingToDo();
        uint256 a = r.amount;
        delete depositReq[msg.sender];
        pendingDeposits -= a;
        _push(address(asset), msg.sender, a);
        emit DepositCancelled(msg.sender, a);
    }

    /// @notice Queue a withdrawal of `shares`. Assets (and the shares' premium) are claimable after the next processRound.
    function requestWithdraw(uint256 shares) external nonReentrant {
        if (shares == 0) revert BadParam();
        _settleProcessed(msg.sender);
        _accrue(msg.sender);
        if (balanceOf[msg.sender] < shares) revert BadParam();
        Request storage r = withdrawReq[msg.sender];
        if (r.amount > 0) {
            // same epoch top-up: realise premium earned by the existing escrowed shares first
            rewards[msg.sender] += (uint256(r.amount) * (accPerShare - r.accSnap)) / ACC;
        }
        r.amount += uint128(shares);
        r.epoch = uint64(epoch);
        r.accSnap = accPerShare;
        _move(msg.sender, address(this), shares);
        pendingWithdrawShares += shares;
        emit WithdrawRequested(msg.sender, shares, epoch);
    }

    /// @notice Collect processed deposits (as shares), processed withdrawals (as stock) and USDG premium.
    function claim() external nonReentrant {
        (uint256 sh, uint256 as_) = _settleProcessed(msg.sender);
        _accrue(msg.sender);
        uint256 usdc = rewards[msg.sender];
        rewards[msg.sender] = 0;
        if (usdc > 0) _push(address(stable), msg.sender, usdc);
        if (sh == 0 && as_ == 0 && usdc == 0) revert NothingToDo();
        emit Claimed(msg.sender, sh, as_, usdc);
    }

    // ─── Rounds ───────────────────────────────────────────────────────────────

    /// @notice Keeper: write this round's covered call. Bounded by the oracle price and the vault's parameters.
    function startRound(uint256 strike, uint256 premium) external nonReentrant returns (uint256 id) {
        if (msg.sender != keeper) revert NotKeeper();
        if (roundActive) revert RoundIsActive();
        if (needsProcess) revert MustProcess();
        (uint256 price, uint256 updatedAt) = oracle.latest(address(asset));
        if (price == 0 || block.timestamp > updatedAt + maxPriceAge) revert StalePrice();
        if (strike * 10_000 < price * (10_000 + uint256(minOtmBps))) revert StrikeTooLow();
        if (premium * 10_000 < strike * uint256(minPremiumBps)) revert PremiumTooLow();

        uint256 free = asset.balanceOf(address(this)) - pendingDeposits - reservedAssets;
        uint256 amount = (free * writeRatioBps) / 10_000;
        if (amount == 0) revert NothingToDo();
        uint64 expiry = uint64(oracle.nextExpiry(block.timestamp + MIN_ROUND_LEAD));

        _approve(address(asset), address(options), amount);
        id = options.write(address(asset), true, strike, expiry, amount, premium);
        roundActive = true;
        activeOffer = id;
        roundExpiry = expiry;
        lastRoundStrike = strike;
        lastRoundWritten = amount;
        emit RoundStarted(epoch, id, strike, premium, expiry, amount);
    }

    /// @notice Anyone: after expiry (settled or void), take back collateral and pay the premium to holders.
    function closeRound() external nonReentrant {
        if (!roundActive) revert NothingToDo();
        if (!options.getOffer(activeOffer).writerSettled) options.settleWriter(activeOffer); // reverts until settled or void
        uint256 a0 = asset.balanceOf(address(this));
        uint256 u0 = stable.balanceOf(address(this));
        if (options.credit(address(asset), address(this)) > 0) options.withdraw(address(asset));
        if (options.credit(address(stable), address(this)) > 0) options.withdraw(address(stable));
        uint256 assetsBack = asset.balanceOf(address(this)) - a0;
        uint256 prem = stable.balanceOf(address(this)) - u0;

        uint256 fee = (prem * perfFeeBps) / 10_000;
        uint256 net = prem - fee;
        if (fee > 0) _push(address(stable), feeRecipient, fee);
        if (net > 0) {
            if (totalSupply == 0) _push(address(stable), feeRecipient, net); // nobody to pay (cannot happen with a live round)
            else accPerShare += (net * ACC) / totalSupply;
        }
        lastRoundPremium = net;
        roundActive = false;
        needsProcess = true;
        emit RoundClosed(epoch, activeOffer, assetsBack, net, fee);
    }

    /// @notice Anyone, whenever no round is live: price the vault and process queued deposits and withdrawals.
    function processRound() external nonReentrant {
        if (roundActive) revert RoundIsActive();
        uint256 e = epoch;
        uint256 assets = asset.balanceOf(address(this)) - pendingDeposits - reservedAssets;
        uint256 supply = totalSupply;

        // withdrawals first, at the current price
        uint256 w = pendingWithdrawShares;
        uint256 out = (w * (assets + 1)) / (supply + VIRTUAL_SHARES);
        if (out > assets) out = assets;
        if (w > 0) {
            _burn(address(this), w);
            reservedAssets += out;
            wdShares[e] = w;
            wdAssets[e] = out;
        }
        // deposits at the same price
        uint256 d = pendingDeposits;
        uint256 minted = (d * (totalSupply + VIRTUAL_SHARES)) / (assets - out + 1);
        if (d > 0) {
            _mint(address(this), minted);
            depAssets[e] = d;
            depShares[e] = minted;
        }
        accAtProcess[e] = accPerShare;
        pendingDeposits = 0;
        pendingWithdrawShares = 0;
        needsProcess = false;
        epoch = e + 1;
        emit Processed(e, assets, supply, d, minted, w, out);
    }

    // ─── Views ────────────────────────────────────────────────────────────────

    /// @notice Stock owned by current holders (excludes queued deposits and reserved withdrawals),
    ///         including stock locked in the live round.
    function totalAssets() public view returns (uint256 a) {
        a = asset.balanceOf(address(this)) - pendingDeposits - reservedAssets;
        if (roundActive) a += options.getOffer(activeOffer).collateral;
    }

    function pendingRewards(address user) external view returns (uint256) {
        uint256 r = rewards[user] + (balanceOf[user] * (accPerShare - accPaid[user])) / ACC;
        Request memory d = depositReq[user];
        if (d.amount > 0 && d.epoch < epoch) {
            uint256 sh = (uint256(d.amount) * depShares[d.epoch]) / depAssets[d.epoch];
            r += (sh * (accPerShare - accAtProcess[d.epoch])) / ACC;
        }
        Request memory w = withdrawReq[user];
        if (w.amount > 0) {
            uint256 idx = w.epoch < epoch ? accAtProcess[w.epoch] : accPerShare;
            r += (uint256(w.amount) * (idx - w.accSnap)) / ACC;
        }
        return r;
    }

    // ─── ERC-20 ───────────────────────────────────────────────────────────────

    function transfer(address to, uint256 value) external returns (bool) {
        _transfer(msg.sender, to, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) allowance[from][msg.sender] = a - value;
        _transfer(from, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    // ─── Admin ────────────────────────────────────────────────────────────────

    function setKeeper(address k) external onlyOwner {
        if (k == address(0)) revert BadParam();
        keeper = k;
        emit KeeperUpdated(k);
    }

    function setParams(uint16 minOtm, uint16 minPremium, uint16 writeRatio, uint32 priceAge) external onlyOwner {
        _setParams(minOtm, minPremium, writeRatio, priceAge);
    }

    function setFee(uint16 bps, address to) external onlyOwner {
        _setFee(bps, to);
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

    function _setParams(uint16 minOtm, uint16 minPremium, uint16 writeRatio, uint32 priceAge) internal {
        if (minOtm < MIN_OTM_FLOOR_BPS || minOtm > 5_000) revert BadParam();
        if (minPremium == 0 || minPremium > 2_000) revert BadParam();
        if (writeRatio == 0 || writeRatio > 10_000) revert BadParam();
        if (priceAge == 0 || priceAge > 1 days) revert BadParam();
        minOtmBps = minOtm;
        minPremiumBps = minPremium;
        writeRatioBps = writeRatio;
        maxPriceAge = priceAge;
        emit ParamsUpdated(minOtm, minPremium, writeRatio, priceAge);
    }

    function _setFee(uint16 bps, address to) internal {
        if (bps > MAX_PERF_FEE_BPS || to == address(0)) revert BadParam();
        perfFeeBps = bps;
        feeRecipient = to;
        emit FeeUpdated(bps, to);
    }

    /// @dev Turn processed requests into balances: deposit -> shares, withdrawal -> stock sent out.
    function _settleProcessed(address user) internal returns (uint256 sharesOut, uint256 assetsOut) {
        Request memory d = depositReq[user];
        if (d.amount > 0 && d.epoch < epoch) {
            delete depositReq[user];
            sharesOut = (uint256(d.amount) * depShares[d.epoch]) / depAssets[d.epoch];
            _accrue(user);
            rewards[user] += (sharesOut * (accPerShare - accAtProcess[d.epoch])) / ACC;
            _moveNoAccrue(address(this), user, sharesOut);
        }
        Request memory w = withdrawReq[user];
        if (w.amount > 0 && w.epoch < epoch) {
            delete withdrawReq[user];
            assetsOut = (uint256(w.amount) * wdAssets[w.epoch]) / wdShares[w.epoch];
            rewards[user] += (uint256(w.amount) * (accAtProcess[w.epoch] - w.accSnap)) / ACC;
            reservedAssets -= assetsOut;
            if (assetsOut > 0) _push(address(asset), user, assetsOut);
        }
    }

    function _accrue(address user) internal {
        if (user == address(this)) return;
        uint256 a = accPerShare;
        uint256 paid = accPaid[user];
        if (a != paid) {
            rewards[user] += (balanceOf[user] * (a - paid)) / ACC;
            accPaid[user] = a;
        }
    }

    function _transfer(address from, address to, uint256 value) internal {
        if (to == address(0) || to == address(this)) revert BadParam();
        _accrue(from);
        _accrue(to);
        _moveNoAccrue(from, to, value);
    }

    function _move(address from, address to, uint256 value) internal {
        _accrue(from);
        _accrue(to);
        _moveNoAccrue(from, to, value);
    }

    function _moveNoAccrue(address from, address to, uint256 value) internal {
        balanceOf[from] -= value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }

    function _mint(address to, uint256 value) internal {
        totalSupply += value;
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }

    function _burn(address from, uint256 value) internal {
        balanceOf[from] -= value;
        totalSupply -= value;
        emit Transfer(from, address(0), value);
    }

    function _approve(address token, address spender, uint256 amount) internal {
        _call(token, abi.encodeWithSelector(IERC20.approve.selector, spender, 0));
        _call(token, abi.encodeWithSelector(IERC20.approve.selector, spender, amount));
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
