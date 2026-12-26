// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title ChainBuyback
 * @notice Collects ChainInk protocol fees in the stablecoin (USDG on Ink), buys $CHAIN on Uniswap and
 *         burns it.
 *
 *  - Fee sources: ChainInkOptions and ChainInkCashOptions credit their fee here (anyone can call
 *    `collect` to pull it in); covered-call vaults send their performance fee here directly.
 *  - The keeper calls `buyAndBurn`. The contract quotes the route itself (Uniswap QuoterV2 for v3
 *    routes, V4Quoter for v4 routes) and rejects the trade if the keeper's minimum is worse than
 *    `maxSlippageBps` below that quote, so a compromised keeper cannot sell the fees at a bad price.
 *    Each buy is capped at `maxPerBuy`.
 *  - The route can be one or more hops, all on Uniswap v3 or all on Uniswap v4 (for example
 *    USDG -> ETH -> $CHAIN), because launchpad tokens usually trade against ETH.
 *  - Bought $CHAIN is burned: through the token's own `burn` if it has one, otherwise by sending it
 *    to 0x…dEaD. `totalBurned` and `totalSpent` are tracked on-chain.
 *  - The $CHAIN token is set once and can never be changed. The owner can later move the route to
 *    another Uniswap pool for the same token (liquidity migrates); every route must start in the
 *    stablecoin and end in $CHAIN, and every buy is still checked against Uniswap's own quote.
 *  - After $CHAIN is set, the stablecoin can only leave through buybacks. Before it (token not
 *    launched yet) the owner may move fees out, so they are never stuck if launch plans change.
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

interface IQuoterV2 {
    function quoteExactInput(bytes memory path, uint256 amountIn)
        external
        returns (uint256 amountOut, uint160[] memory sqrtPriceX96AfterList, uint32[] memory initializedTicksCrossedList, uint256 gasEstimate);
}

interface ISwapRouter02 {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}

interface IV4Quoter {
    struct PathKey {
        address intermediateCurrency;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
        bytes hookData;
    }

    struct QuoteExactParams {
        address exactCurrency;
        PathKey[] path;
        uint128 exactAmount;
    }

    function quoteExactInput(QuoteExactParams memory params) external returns (uint256 amountOut, uint256 gasEstimate);
}

contract ChainBuyback {
    enum Kind { None, V3, V4 }

    struct ExactInputParams {
        address currencyIn;
        IV4Quoter.PathKey[] path;
        uint256[] maxHopSlippage;
        uint128 amountIn;
        uint128 amountOutMinimum;
    }

    struct Init {
        address usdc;
        address permit2;
        address router;
        address quoter;
        address swapRouter;
        address quoterV2;
        address owner;
        address keeper;
        uint256 maxPerBuy;
        uint16 maxSlippageBps;
    }

    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint16 public constant MAX_SLIPPAGE_CAP = 1_000; // 10%
    uint256 public constant MAX_HOPS = 3;

    address public immutable usdc;          // the fee stablecoin (USDG on Ink); name kept for the app's ABI
    address public immutable permit2;
    address public immutable router;        // Universal Router (v4 routes)
    address public immutable quoter;        // V4Quoter
    address public immutable swapRouter;    // SwapRouter02 (v3 routes)
    address public immutable quoterV2;      // QuoterV2 (v3 routes)

    address public owner;
    address public pendingOwner;
    address public keeper;

    address public chain;
    Kind public routeKind;
    bytes public v3Path;                    // stable | fee | token | fee | ... | $CHAIN
    IV4Quoter.PathKey[] internal _v4Path;   // hops after the stablecoin; the last currency is $CHAIN

    uint256 public maxPerBuy;
    uint16 public maxSlippageBps;

    uint256 public totalSpent;    // stablecoin spent on buybacks
    uint256 public totalBurned;   // $CHAIN burned
    uint256 public buyCount;

    uint256 private _lock = 1;

    event ChainSet(address indexed chain);
    event RouteSet(Kind kind, bytes32 routeHash);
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
    error BadRoute();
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

    constructor(Init memory p) {
        if (p.usdc == address(0) || p.permit2 == address(0) || p.router == address(0) || p.quoter == address(0)) revert BadParam();
        if (p.swapRouter == address(0) || p.quoterV2 == address(0) || p.owner == address(0) || p.keeper == address(0)) revert BadParam();
        usdc = p.usdc;
        permit2 = p.permit2;
        router = p.router;
        quoter = p.quoter;
        swapRouter = p.swapRouter;
        quoterV2 = p.quoterV2;
        owner = p.owner;
        keeper = p.keeper;
        _setLimits(p.maxPerBuy, p.maxSlippageBps);
        emit OwnershipTransferred(address(0), p.owner);
        emit KeeperUpdated(p.keeper);
    }

    // ─── Fees in ──────────────────────────────────────────────────────────────

    /// @notice Pull stablecoin fees credited to this contract by the options contracts. Anyone may call.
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

    /// @notice Current Uniswap quote for `usdcIn` along the route (eth_call it; quoters are not views).
    function quote(uint256 usdcIn) public returns (uint256 amountOut) {
        if (chain == address(0)) revert ChainNotSet();
        if (usdcIn == 0 || usdcIn > type(uint128).max) revert BadParam();
        if (routeKind == Kind.V3) {
            (amountOut,,,) = IQuoterV2(quoterV2).quoteExactInput(v3Path, usdcIn);
        } else {
            (amountOut,) = IV4Quoter(quoter).quoteExactInput(IV4Quoter.QuoteExactParams({
                exactCurrency: usdc,
                path: _v4Path,
                exactAmount: uint128(usdcIn)
            }));
        }
    }

    function buyAndBurn(uint256 usdcIn, uint256 minOut) external nonReentrant returns (uint256 got) {
        if (msg.sender != keeper) revert NotKeeper();
        if (chain == address(0)) revert ChainNotSet();
        if (usdcIn == 0 || usdcIn > maxPerBuy || usdcIn > IERC20(usdc).balanceOf(address(this))) revert TooMuch();

        uint256 q = quote(usdcIn);
        if (minOut == 0 || minOut * 10_000 < q * (10_000 - uint256(maxSlippageBps))) revert MinOutTooLow(minOut, q);

        uint256 before = IERC20(chain).balanceOf(address(this));
        if (routeKind == Kind.V3) {
            // Exact allowance for this trade only, cleared afterwards.
            _call(usdc, abi.encodeWithSelector(IERC20.approve.selector, swapRouter, usdcIn));
            ISwapRouter02(swapRouter).exactInput(ISwapRouter02.ExactInputParams({
                path: v3Path,
                recipient: address(this),
                amountIn: usdcIn,
                amountOutMinimum: minOut
            }));
            _call(usdc, abi.encodeWithSelector(IERC20.approve.selector, swapRouter, 0));
        } else {
            // Stablecoin -> Permit2 -> Universal Router, for exactly this amount and this block only.
            _call(usdc, abi.encodeWithSelector(IERC20.approve.selector, permit2, usdcIn));
            IPermit2(permit2).approve(usdc, router, uint160(usdcIn), uint48(block.timestamp));
            IUniversalRouter(router).execute(hex"10", _v4Swap(usdcIn, minOut), block.timestamp);
        }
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

    // ─── Views ────────────────────────────────────────────────────────────────

    function v4Path() external view returns (IV4Quoter.PathKey[] memory) {
        return _v4Path;
    }

    // ─── Admin ────────────────────────────────────────────────────────────────

    /// @notice One-time: set $CHAIN, bought through Uniswap v3 along `path`
    ///         (stable | fee | [token | fee |]… $CHAIN, as Uniswap encodes it).
    function setChainV3(address token, bytes calldata path) external onlyOwner {
        _setChain(token);
        _routeV3(path);
    }

    /// @notice One-time: set $CHAIN, bought through Uniswap v4 along `path` (hops after the stablecoin).
    function setChainV4(address token, IV4Quoter.PathKey[] calldata path) external onlyOwner {
        _setChain(token);
        _routeV4(path);
    }

    /// @notice Move the buyback to another Uniswap v3 route for the same $CHAIN.
    function setRouteV3(bytes calldata path) external onlyOwner {
        if (chain == address(0)) revert ChainNotSet();
        _routeV3(path);
    }

    /// @notice Move the buyback to another Uniswap v4 route for the same $CHAIN.
    function setRouteV4(IV4Quoter.PathKey[] calldata path) external onlyOwner {
        if (chain == address(0)) revert ChainNotSet();
        _routeV4(path);
    }

    function setLimits(uint256 maxPerBuy_, uint16 maxSlippageBps_) external onlyOwner {
        _setLimits(maxPerBuy_, maxSlippageBps_);
    }

    function setKeeper(address k) external onlyOwner {
        if (k == address(0)) revert BadParam();
        keeper = k;
        emit KeeperUpdated(k);
    }

    /// @notice Move tokens out. The stablecoin only while $CHAIN is not set; never $CHAIN itself.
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

    function _setChain(address token) internal {
        if (chain != address(0)) revert ChainAlreadySet();
        if (token == address(0) || token == usdc || token.code.length == 0) revert BadParam();
        chain = token;
        emit ChainSet(token);
    }

    function _routeV3(bytes calldata path) internal {
        // 20-byte token, then (3-byte fee + 20-byte token) per hop.
        uint256 n = path.length;
        if (n < 43 || (n - 20) % 23 != 0 || (n - 20) / 23 > MAX_HOPS) revert BadRoute();
        if (address(bytes20(path[0:20])) != usdc || address(bytes20(path[n - 20:n])) != chain) revert BadRoute();
        v3Path = path;
        delete _v4Path;
        routeKind = Kind.V3;
        emit RouteSet(Kind.V3, keccak256(path));
    }

    function _routeV4(IV4Quoter.PathKey[] calldata path) internal {
        uint256 n = path.length;
        if (n == 0 || n > MAX_HOPS || path[n - 1].intermediateCurrency != chain) revert BadRoute();
        delete _v4Path;
        for (uint256 i = 0; i < n; i++) {
            if (path[i].hookData.length != 0) revert BadRoute();
            if (i + 1 < n && (path[i].intermediateCurrency == usdc || path[i].intermediateCurrency == chain)) revert BadRoute();
            _v4Path.push(path[i]);
        }
        delete v3Path;
        routeKind = Kind.V4;
        emit RouteSet(Kind.V4, keccak256(abi.encode(path)));
    }

    function _setLimits(uint256 maxPerBuy_, uint16 maxSlippageBps_) internal {
        if (maxPerBuy_ == 0 || maxSlippageBps_ == 0 || maxSlippageBps_ > MAX_SLIPPAGE_CAP) revert BadParam();
        maxPerBuy = maxPerBuy_;
        maxSlippageBps = maxSlippageBps_;
        emit LimitsUpdated(maxPerBuy_, maxSlippageBps_);
    }

    /// @dev V4_SWAP input: SWAP_EXACT_IN (0x07), SETTLE_ALL (0x0c), TAKE_ALL (0x0f).
    function _v4Swap(uint256 usdcIn, uint256 minOut) internal view returns (bytes[] memory inputs) {
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(ExactInputParams({
            currencyIn: usdc,
            path: _v4Path,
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
