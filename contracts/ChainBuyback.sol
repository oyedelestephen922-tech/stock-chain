// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title ChainBuyback
 * @notice Collects ElyChain protocol fees in USDC, buys $CHAIN on its Uniswap v4 pool and burns it.
 *
 *  - Fee sources: ElyOptions and ElyCashOptions credit their fee here (anyone can call `collect` to
 *    pull it in); covered-call vaults send their performance fee here directly.
 *  - The keeper calls `buyAndBurn`. The contract quotes the pool itself (Uniswap V4Quoter) and
 *    rejects the trade if the keeper's minimum is worse than `maxSlippageBps` below that quote, so a
 *    compromised keeper cannot sell the fees at a bad price. Each buy is capped at `maxPerBuy`.
 *  - Bought $CHAIN is burned: through the token's own `burn` if it has one, otherwise by sending it
 *    to 0x…dEaD. `totalBurned` and `totalSpent` are tracked on-chain.
 *  - $CHAIN is set once with `setChain` when the token and its pool exist, and can never be changed.
 *  - After `setChain`, USDC can only leave through buybacks. Before it (token not launched yet) the
 *    owner may move fees out, so they are never stuck if launch plans change.
 */

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IBurnable {
    function burn(uint256 amount) external;
}

interface IFeeSource {
    function withdraw(address token) external;
    function credit(address token, address account) external view returns (uint256);
}

interface IPermit2 {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

interface IUniversalRouter {
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

interface IV4Quoter {
    struct PoolKey {
        address currency0;
        address currency1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    struct QuoteExactSingleParams {
        PoolKey poolKey;
        bool zeroForOne;
        uint128 exactAmount;
        bytes hookData;
    }

    function quoteExactInputSingle(QuoteExactSingleParams memory params) external returns (uint256 amountOut, uint256 gasEstimate);
}

contract ChainBuyback {
    struct PathKey {
        address intermediateCurrency;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
        bytes hookData;
    }

    struct ExactInputParams {
        address currencyIn;
        PathKey[] path;
        uint256[] maxHopSlippage;
        uint128 amountIn;
        uint128 amountOutMinimum;
    }

    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint16 public constant MAX_SLIPPAGE_CAP = 1_000; // 10%

    address public immutable usdc;
    address public immutable permit2;
    address public immutable router;
    address public immutable quoter;

    address public owner;
    address public pendingOwner;
    address public keeper;

    address public chain;
    IV4Quoter.PoolKey public chainPool;
    bool public chainIsCurrency0;

    uint256 public maxPerBuy;
    uint16 public maxSlippageBps;

    uint256 public totalSpent;    // USDC spent on buybacks
    uint256 public totalBurned;   // $CHAIN burned
    uint256 public buyCount;

    uint256 private _lock = 1;

    event ChainSet(address indexed chain, bytes32 poolId);
    event Collected(address indexed source, uint256 amount);
    event BoughtAndBurned(uint256 usdcIn, uint256 chainOut, uint256 quote, bool viaBurn);
    event LimitsUpdated(uint256 maxPerBuy, uint16 maxSlippageBps);
    event KeeperUpdated(address keeper);
    event Swept(address indexed token, address indexed to, uint256 amount);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotKeeper();
    error Reentrancy();
    error BadParam();
    error ChainNotSet();
    error ChainAlreadySet();
    error TooMuch();
    error MinOutTooLow(uint256 minOut, uint256 quote);
    error Received(uint256 got, uint256 minOut);
    error Locked();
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

    constructor(
        address usdc_,
        address permit2_,
        address router_,
        address quoter_,
        address owner_,
        address keeper_,
        uint256 maxPerBuy_,
        uint16 maxSlippageBps_
    ) {
        if (usdc_ == address(0) || permit2_ == address(0) || router_ == address(0) || quoter_ == address(0)) revert BadParam();
        if (owner_ == address(0) || keeper_ == address(0)) revert BadParam();
        usdc = usdc_;
        permit2 = permit2_;
        router = router_;
        quoter = quoter_;
        owner = owner_;
        keeper = keeper_;
        _setLimits(maxPerBuy_, maxSlippageBps_);
        emit OwnershipTransferred(address(0), owner_);
        emit KeeperUpdated(keeper_);
    }

    // ─── Fees in ──────────────────────────────────────────────────────────────

    /// @notice Pull USDC fees credited to this contract by the options contracts. Anyone may call.
    function collect(address[] calldata sources) external nonReentrant {
        for (uint256 i = 0; i < sources.length; i++) {
            uint256 c = IFeeSource(sources[i]).credit(usdc, address(this));
            if (c == 0) continue;
            uint256 b = IERC20(usdc).balanceOf(address(this));
            IFeeSource(sources[i]).withdraw(usdc);
            emit Collected(sources[i], IERC20(usdc).balanceOf(address(this)) - b);
        }
    }

    // ─── Buyback ──────────────────────────────────────────────────────────────

    /// @notice Current pool quote for `usdcIn` (eth_call it; the quoter is not a view function).
    function quote(uint256 usdcIn) public returns (uint256 amountOut) {
        if (chain == address(0)) revert ChainNotSet();
        (amountOut,) = IV4Quoter(quoter).quoteExactInputSingle(IV4Quoter.QuoteExactSingleParams({
            poolKey: chainPool,
            zeroForOne: !chainIsCurrency0, // selling USDC
            exactAmount: uint128(usdcIn),
            hookData: ""
        }));
    }

    function buyAndBurn(uint256 usdcIn, uint256 minOut) external nonReentrant returns (uint256 got) {
        if (msg.sender != keeper) revert NotKeeper();
        if (chain == address(0)) revert ChainNotSet();
        if (usdcIn == 0 || usdcIn > maxPerBuy || usdcIn > IERC20(usdc).balanceOf(address(this))) revert TooMuch();

        uint256 q = quote(usdcIn);
        if (minOut == 0 || minOut * 10_000 < q * (10_000 - uint256(maxSlippageBps))) revert MinOutTooLow(minOut, q);

        // USDC -> Permit2 -> Universal Router, for exactly this amount and this block only.
        _call(usdc, abi.encodeWithSelector(IERC20.approve.selector, permit2, usdcIn));
        IPermit2(permit2).approve(usdc, router, uint160(usdcIn), uint48(block.timestamp));

        uint256 before = IERC20(chain).balanceOf(address(this));
        IUniversalRouter(router).execute(hex"10", _v4Swap(usdcIn, minOut), block.timestamp);
        got = IERC20(chain).balanceOf(address(this)) - before;
        if (got < minOut) revert Received(got, minOut);

        bool viaBurn;
        try IBurnable(chain).burn(got) {
            viaBurn = true;
        } catch {
            _call(chain, abi.encodeWithSelector(IERC20.transfer.selector, DEAD, got));
        }
        totalSpent += usdcIn;
        totalBurned += got;
        buyCount += 1;
        emit BoughtAndBurned(usdcIn, got, q, viaBurn);
    }

    // ─── Admin ────────────────────────────────────────────────────────────────

    /// @notice One-time: point the buyback at $CHAIN and its CHAIN/USDC Uniswap v4 pool.
    function setChain(address token, IV4Quoter.PoolKey calldata key) external onlyOwner {
        if (chain != address(0)) revert ChainAlreadySet();
        bool c0 = key.currency0 == token && key.currency1 == usdc;
        bool c1 = key.currency1 == token && key.currency0 == usdc;
        if (token == address(0) || (!c0 && !c1) || token.code.length == 0) revert BadParam();
        chain = token;
        chainPool = key;
        chainIsCurrency0 = c0;
        emit ChainSet(token, keccak256(abi.encode(key)));
    }

    function setLimits(uint256 maxPerBuy_, uint16 maxSlippageBps_) external onlyOwner {
        _setLimits(maxPerBuy_, maxSlippageBps_);
    }

    function setKeeper(address k) external onlyOwner {
        if (k == address(0)) revert BadParam();
        keeper = k;
        emit KeeperUpdated(k);
    }

    /// @notice Move tokens out. USDC only while $CHAIN is not set; never $CHAIN itself.
    function sweep(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert BadParam();
        if (chain != address(0) && (token == usdc || token == chain)) revert Locked();
        _call(token, abi.encodeWithSelector(IERC20.transfer.selector, to, amount));
        emit Swept(token, to, amount);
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

    function _setLimits(uint256 maxPerBuy_, uint16 maxSlippageBps_) internal {
        if (maxPerBuy_ == 0 || maxSlippageBps_ == 0 || maxSlippageBps_ > MAX_SLIPPAGE_CAP) revert BadParam();
        maxPerBuy = maxPerBuy_;
        maxSlippageBps = maxSlippageBps_;
        emit LimitsUpdated(maxPerBuy_, maxSlippageBps_);
    }

    /// @dev V4_SWAP input: SWAP_EXACT_IN (0x07), SETTLE_ALL (0x0c), TAKE_ALL (0x0f). Same layout the
    ///      Elysium Universal Router executes for the app's own swaps.
    function _v4Swap(uint256 usdcIn, uint256 minOut) internal view returns (bytes[] memory inputs) {
        PathKey[] memory path = new PathKey[](1);
        path[0] = PathKey({
            intermediateCurrency: chain,
            fee: chainPool.fee,
            tickSpacing: chainPool.tickSpacing,
            hooks: chainPool.hooks,
            hookData: ""
        });
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(ExactInputParams({
            currencyIn: usdc,
            path: path,
            maxHopSlippage: new uint256[](0),
            amountIn: uint128(usdcIn),
            amountOutMinimum: uint128(minOut)
        }));
        params[1] = abi.encode(usdc, usdcIn);
        params[2] = abi.encode(chain, minOut);
        inputs = new bytes[](1);
        inputs[0] = abi.encode(hex"070c0f", params);
    }

    function _call(address token, bytes memory data) private {
        if (token.code.length == 0) revert TransferFailed();
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
