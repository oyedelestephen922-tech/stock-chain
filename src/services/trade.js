/**
 * Spot trading of EQX stock tokens on Elysium, straight through Uniswap's own v4 contracts:
 *   quote   -> V4Quoter.quoteExactInputSingle (eth_call, nothing is signed)
 *   approve -> exact ERC-20 allowance to Permit2, then a short-lived Permit2 signature for the
 *              Universal Router (amount = this trade only, expires in 30 minutes)
 *   swap    -> UniversalRouter.execute(PERMIT2_PERMIT?, V4_SWAP[SWAP_EXACT_IN, SETTLE_ALL, TAKE_ALL])
 *
 * ElyChain has no contract in this path and never holds user funds for spot trades.
 * The calldata layout matches swaps that the Elysium Universal Router already executes on-chain
 * (ExactInputParams with a maxHopSlippage array).
 */
import { encodeAbiParameters, encodeFunctionData, formatUnits, keccak256, parseAbi, parseUnits } from 'viem';
import { CHAIN_ID, EQUITY_BY_SYMBOL, EQUITIES, UNISWAP, USDC } from '../config/elysium.js';
import { publicClient as defaultClient } from '../lib/chain.js';

const ERC20 = parseAbi([
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
]);
const PERMIT2 = parseAbi(['function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)']);
const ROUTER = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable']);
const QUOTER = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }',
  'function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)',
]);
const STATE_VIEW = parseAbi(['function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)', 'function getLiquidity(bytes32 poolId) view returns (uint128)']);
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const CMD_PERMIT2_PERMIT = '0a';
const CMD_V4_SWAP = '10';
const ACTIONS = '0x070c0f'; // SWAP_EXACT_IN, SETTLE_ALL, TAKE_ALL
const PERMIT_TTL = 30 * 60;

const POOL_KEY = { type: 'tuple', components: [
  { name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' }, { name: 'fee', type: 'uint24' },
  { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' },
] };
const EXACT_INPUT_PARAMS = [{ type: 'tuple', components: [
  { name: 'currencyIn', type: 'address' },
  { name: 'path', type: 'tuple[]', components: [
    { name: 'intermediateCurrency', type: 'address' }, { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' },
    { name: 'hooks', type: 'address' }, { name: 'hookData', type: 'bytes' },
  ] },
  { name: 'maxHopSlippage', type: 'uint256[]' },
  { name: 'amountIn', type: 'uint128' },
  { name: 'amountOutMinimum', type: 'uint128' },
] }];
const PERMIT_SINGLE = { type: 'tuple', components: [
  { name: 'details', type: 'tuple', components: [
    { name: 'token', type: 'address' }, { name: 'amount', type: 'uint160' }, { name: 'expiration', type: 'uint48' }, { name: 'nonce', type: 'uint48' },
  ] },
  { name: 'spender', type: 'address' },
  { name: 'sigDeadline', type: 'uint256' },
] };

/** Tokens and pool for one side of a trade. Buy = USDC -> stock, sell = stock -> USDC. */
export function legs(symbol, side) {
  const stock = EQUITY_BY_SYMBOL[symbol];
  if (!stock) throw new Error(`${symbol} is not listed on Elysium.`);
  const buy = side === 'buy';
  return {
    stock,
    tokenIn: buy ? USDC : stock,
    tokenOut: buy ? stock : USDC,
    zeroForOne: !buy, // the stock is currency0 in every EQX/USDC pool
    pool: stock.pool,
  };
}

const sqrtToPrice = (sqrtPriceX96, stockDecimals) => {
  const r = Number(sqrtPriceX96) / 2 ** 96;
  return r * r * 10 ** (stockDecimals - USDC.decimals); // USDC per whole share
};

/** Mid price (USDC per share) and active liquidity of every EQX/USDC pool, read in one multicall. */
export async function getPoolPrices({ client = defaultClient } = {}) {
  const ids = EQUITIES.map((e) => keccak256(encodeAbiParameters([POOL_KEY], [e.pool])));
  const calls = ids.flatMap((id) => [
    { address: UNISWAP.stateView, abi: STATE_VIEW, functionName: 'getSlot0', args: [id] },
    { address: UNISWAP.stateView, abi: STATE_VIEW, functionName: 'getLiquidity', args: [id] },
  ]);
  const res = await client.multicall({ contracts: calls, allowFailure: true });
  const out = {};
  EQUITIES.forEach((e, i) => {
    const slot0 = res[2 * i];
    const liq = res[2 * i + 1];
    if (slot0.status !== 'success' || !slot0.result[0]) return;
    out[e.symbol] = { price: sqrtToPrice(slot0.result[0], e.decimals), liquidity: liq.status === 'success' ? liq.result : 0n, poolId: ids[i] };
  });
  if (!Object.keys(out).length) throw new Error('Could not read the Uniswap pools.');
  return out;
}

/**
 * Executable quote for an exact-input swap.
 * @returns {{ amountIn, amountOut, receive, minReceive, minOutRaw, execPrice, midPrice, impactPct, gas }}
 */
export async function quoteSwap({ symbol, side, amount, slippagePct, client = defaultClient }) {
  const { stock, tokenIn, tokenOut, zeroForOne, pool } = legs(symbol, side);
  let amountIn;
  try { amountIn = parseUnits(String(amount), tokenIn.decimals); } catch { return null; }
  if (amountIn <= 0n) return null;

  const [{ result }, prices] = await Promise.all([
    client.simulateContract({
      address: UNISWAP.v4Quoter, abi: QUOTER, functionName: 'quoteExactInputSingle',
      args: [{ poolKey: pool, zeroForOne, exactAmount: amountIn, hookData: '0x' }],
    }),
    getPoolPrices({ client }).catch(() => ({})),
  ]);
  const [amountOut, gas] = result;
  if (amountOut === 0n) throw new Error('The pool returned nothing for this size. Try a smaller amount.');

  const bps = BigInt(Math.round(Math.min(50, Math.max(0.01, slippagePct)) * 100));
  const minOutRaw = (amountOut * (10_000n - bps)) / 10_000n;
  const inNum = Number(formatUnits(amountIn, tokenIn.decimals));
  const outNum = Number(formatUnits(amountOut, tokenOut.decimals));
  const execPrice = side === 'buy' ? inNum / outNum : outNum / inNum; // USDC per share
  const midPrice = prices[stock.symbol]?.price ?? null;
  const impactPct = midPrice ? (side === 'buy' ? execPrice / midPrice - 1 : 1 - execPrice / midPrice) * 100 : null;

  return {
    amountIn, amountOut, minOutRaw, gas,
    receive: outNum,
    minReceive: Number(formatUnits(minOutRaw, tokenOut.decimals)),
    execPrice, midPrice, impactPct,
    tokenIn, tokenOut,
  };
}

/** Build UniversalRouter.execute calldata for an exact-input single-pool v4 swap. */
export function buildSwapCalldata({ tokenIn, tokenOut, pool, amountIn, minOut, permit, signature, deadline }) {
  const swapParams = encodeAbiParameters(EXACT_INPUT_PARAMS, [{
    currencyIn: tokenIn.address,
    path: [{ intermediateCurrency: tokenOut.address, fee: pool.fee, tickSpacing: pool.tickSpacing, hooks: pool.hooks, hookData: '0x' }],
    maxHopSlippage: [],
    amountIn,
    amountOutMinimum: minOut,
  }]);
  const settle = encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [tokenIn.address, amountIn]);
  const take = encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [tokenOut.address, minOut]);
  const v4Input = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], [ACTIONS, [swapParams, settle, take]]);

  let commands = '0x' + CMD_V4_SWAP;
  const inputs = [v4Input];
  if (permit) {
    commands = '0x' + CMD_PERMIT2_PERMIT + CMD_V4_SWAP;
    inputs.unshift(encodeAbiParameters([PERMIT_SINGLE, { type: 'bytes' }], [permit, signature]));
  }
  return encodeFunctionData({ abi: ROUTER, functionName: 'execute', args: [commands, inputs, deadline] });
}

/**
 * Execute a swap from the connected wallet.
 * @param walletClient viem wallet client (see lib/chain.js walletClientFor)
 * @returns {{ hash, approvalHash, received }} received = actual output (human units) read from the receipt
 */
export async function executeSwap({ symbol, side, quote, walletClient, client = defaultClient, onStatus }) {
  const account = walletClient.account.address;
  const { tokenIn, tokenOut, pool } = legs(symbol, side);
  const { amountIn, minOutRaw } = quote;
  const now = BigInt(Math.floor(Date.now() / 1000));

  const balance = await client.readContract({ address: tokenIn.address, abi: ERC20, functionName: 'balanceOf', args: [account] });
  if (balance < amountIn) throw new Error(`Not enough ${tokenIn.symbol}: you have ${formatUnits(balance, tokenIn.decimals)}.`);

  // 1. ERC-20 allowance to Permit2, exact amount.
  let approvalHash = null;
  const erc20Allowance = await client.readContract({ address: tokenIn.address, abi: ERC20, functionName: 'allowance', args: [account, UNISWAP.permit2] });
  if (erc20Allowance < amountIn) {
    onStatus?.(`Approve ${formatUnits(amountIn, tokenIn.decimals)} ${tokenIn.symbol} for Uniswap Permit2 in your wallet…`);
    approvalHash = await walletClient.writeContract({ address: tokenIn.address, abi: ERC20, functionName: 'approve', args: [UNISWAP.permit2, amountIn] });
    onStatus?.('Waiting for the approval to confirm…');
    const r = await client.waitForTransactionReceipt({ hash: approvalHash });
    if (r.status !== 'success') throw new Error('The approval transaction reverted.');
  }

  // 2. Permit2 -> Universal Router: reuse a live permit, otherwise sign one for this trade only.
  const [p2Amount, p2Expiry, nonce] = await client.readContract({ address: UNISWAP.permit2, abi: PERMIT2, functionName: 'allowance', args: [account, tokenIn.address, UNISWAP.universalRouter] });
  let permit = null;
  let signature = null;
  if (p2Amount < amountIn || BigInt(p2Expiry) < now + 120n) {
    permit = {
      details: { token: tokenIn.address, amount: amountIn, expiration: Number(now) + PERMIT_TTL, nonce: Number(nonce) },
      spender: UNISWAP.universalRouter,
      sigDeadline: now + BigInt(PERMIT_TTL),
    };
    onStatus?.('Sign the one-time Permit2 message in your wallet (no gas)…');
    signature = await walletClient.signTypedData({
      account: walletClient.account,
      domain: { name: 'Permit2', chainId: CHAIN_ID, verifyingContract: UNISWAP.permit2 },
      types: {
        PermitDetails: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint160' }, { name: 'expiration', type: 'uint48' }, { name: 'nonce', type: 'uint48' }],
        PermitSingle: [{ name: 'details', type: 'PermitDetails' }, { name: 'spender', type: 'address' }, { name: 'sigDeadline', type: 'uint256' }],
      },
      primaryType: 'PermitSingle',
      message: permit,
    });
  }

  // 3. Swap. Simulate first so a revert (slippage, frozen address, paused token) shows before gas is spent.
  const data = buildSwapCalldata({ tokenIn, tokenOut, pool, amountIn, minOut: minOutRaw, permit, signature, deadline: now + 1200n });
  onStatus?.('Checking the swap…');
  await client.call({ account, to: UNISWAP.universalRouter, data });
  onStatus?.('Confirm the swap in your wallet…');
  const hash = await walletClient.sendTransaction({ to: UNISWAP.universalRouter, data, value: 0n });
  onStatus?.('Waiting for confirmation…');
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error('The swap reverted on-chain.');

  let receivedRaw = 0n;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== tokenOut.address.toLowerCase() || log.topics[0] !== TRANSFER_TOPIC) continue;
    if (`0x${log.topics[2].slice(26)}`.toLowerCase() === account.toLowerCase()) receivedRaw += BigInt(log.data);
  }
  return { hash, approvalHash, received: Number(formatUnits(receivedRaw, tokenOut.decimals)) };
}

