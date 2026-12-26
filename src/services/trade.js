/**
 * Spot trading of wrapped xStocks on Ink, straight through Uniswap's own v3 contracts:
 *   quote   -> QuoterV2.quoteExactInputSingle (eth_call, nothing is signed)
 *   approve -> exact ERC-20 allowance to SwapRouter02 for this trade only
 *   swap    -> SwapRouter02.multicall(deadline, [exactInputSingle]) so a stale transaction expires
 *
 * ChainInk has no contract in this path and never holds user funds for spot trades.
 * Every listed stock trades against USDG in its 0.05% Uniswap v3 pool (src/config/ink.js).
 */
import { encodeFunctionData, formatUnits, parseAbi, parseUnits } from 'viem';
import { EQUITY_BY_SYMBOL, EQUITIES, UNISWAP, USDG } from '../config/ink.js';
import { publicClient as defaultClient } from '../lib/chain.js';

const ERC20 = parseAbi([
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
]);
const POOL = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function liquidity() view returns (uint128)',
  'function token0() view returns (address)',
]);
const QUOTER = parseAbi([
  'struct QuoteExactInputSingleParams { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }',
  'function quoteExactInputSingle(QuoteExactInputSingleParams params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);
const ROUTER = parseAbi([
  'struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
  'function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)',
  'function multicall(uint256 deadline, bytes[] data) payable returns (bytes[] results)',
]);
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/** Tokens and pool for one side of a trade. Buy = USDG -> stock, sell = stock -> USDG. */
export function legs(symbol, side) {
  const stock = EQUITY_BY_SYMBOL[symbol];
  if (!stock) throw new Error(`${symbol} is not listed on Ink.`);
  const buy = side === 'buy';
  return { stock, tokenIn: buy ? USDG : stock, tokenOut: buy ? stock : USDG, pool: stock.pool };
}

/** USDG per whole token from a v3 sqrtPriceX96, whichever way the pool sorts the two tokens. */
export function sqrtToPrice(sqrtPriceX96, stock, stockIsToken0) {
  const r = Number(sqrtPriceX96) / 2 ** 96;
  const raw1per0 = r * r;
  const scale = 10 ** (stock.decimals - USDG.decimals);
  return stockIsToken0 ? raw1per0 * scale : scale / raw1per0;
}

// Pool token order never changes; work it out once from the addresses (Uniswap sorts them).
const stockIsToken0 = (stock) => BigInt(stock.address) < BigInt(USDG.address);

/** Mid price (USDG per token) and active liquidity of every listed pool, read in one multicall. */
export async function getPoolPrices({ client = defaultClient } = {}) {
  const calls = EQUITIES.flatMap((e) => [
    { address: e.pool.address, abi: POOL, functionName: 'slot0' },
    { address: e.pool.address, abi: POOL, functionName: 'liquidity' },
  ]);
  const res = await client.multicall({ contracts: calls, allowFailure: true });
  const out = {};
  EQUITIES.forEach((e, i) => {
    const slot0 = res[2 * i];
    const liq = res[2 * i + 1];
    if (slot0.status !== 'success' || !slot0.result[0]) return;
    out[e.symbol] = {
      price: sqrtToPrice(slot0.result[0], e, stockIsToken0(e)),
      liquidity: liq.status === 'success' ? liq.result : 0n,
      pool: e.pool.address,
    };
  });
  if (!Object.keys(out).length) throw new Error('Could not read the Uniswap pools.');
  return out;
}

/**
 * Executable quote for an exact-input swap.
 * @returns {{ amountIn, amountOut, receive, minReceive, minOutRaw, execPrice, midPrice, impactPct, gas }}
 */
export async function quoteSwap({ symbol, side, amount, slippagePct, client = defaultClient }) {
  const { stock, tokenIn, tokenOut, pool } = legs(symbol, side);
  let amountIn;
  try { amountIn = parseUnits(String(amount), tokenIn.decimals); } catch { return null; }
  if (amountIn <= 0n) return null;

  const [{ result }, prices] = await Promise.all([
    client.simulateContract({
      address: UNISWAP.quoterV2, abi: QUOTER, functionName: 'quoteExactInputSingle',
      args: [{ tokenIn: tokenIn.address, tokenOut: tokenOut.address, amountIn, fee: pool.fee, sqrtPriceLimitX96: 0n }],
    }),
    getPoolPrices({ client }).catch(() => ({})),
  ]);
  const [amountOut, , , gas] = result;
  if (amountOut === 0n) throw new Error('The pool returned nothing for this size. Try a smaller amount.');

  const bps = BigInt(Math.round(Math.min(50, Math.max(0.01, slippagePct)) * 100));
  const minOutRaw = (amountOut * (10_000n - bps)) / 10_000n;
  const inNum = Number(formatUnits(amountIn, tokenIn.decimals));
  const outNum = Number(formatUnits(amountOut, tokenOut.decimals));
  const execPrice = side === 'buy' ? inNum / outNum : outNum / inNum; // USDG per token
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

/** SwapRouter02.multicall(deadline, [exactInputSingle]) calldata for one exact-input swap. */
export function buildSwapCalldata({ tokenIn, tokenOut, pool, amountIn, minOut, recipient, deadline }) {
  const swap = encodeFunctionData({
    abi: ROUTER, functionName: 'exactInputSingle',
    args: [{ tokenIn: tokenIn.address, tokenOut: tokenOut.address, fee: pool.fee, recipient, amountIn, amountOutMinimum: minOut, sqrtPriceLimitX96: 0n }],
  });
  return encodeFunctionData({ abi: ROUTER, functionName: 'multicall', args: [deadline, [swap]] });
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

  // 1. Exact ERC-20 allowance to Uniswap's SwapRouter02, for this trade only.
  let approvalHash = null;
  const allowance = await client.readContract({ address: tokenIn.address, abi: ERC20, functionName: 'allowance', args: [account, UNISWAP.swapRouter02] });
  if (allowance < amountIn) {
    onStatus?.(`Approve ${formatUnits(amountIn, tokenIn.decimals)} ${tokenIn.symbol} for Uniswap in your wallet…`);
    approvalHash = await walletClient.writeContract({ address: tokenIn.address, abi: ERC20, functionName: 'approve', args: [UNISWAP.swapRouter02, amountIn] });
    onStatus?.('Waiting for the approval to confirm…');
    const r = await client.waitForTransactionReceipt({ hash: approvalHash });
    if (r.status !== 'success') throw new Error('The approval transaction reverted.');
  }

  // 2. Swap. Simulate first so a revert (slippage, frozen address, paused token) shows before gas is spent.
  const data = buildSwapCalldata({ tokenIn, tokenOut, pool, amountIn, minOut: minOutRaw, recipient: account, deadline: now + 1200n });
  onStatus?.('Checking the swap…');
  await client.call({ account, to: UNISWAP.swapRouter02, data });
  onStatus?.('Confirm the swap in your wallet…');
  const hash = await walletClient.sendTransaction({ to: UNISWAP.swapRouter02, data, value: 0n });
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
