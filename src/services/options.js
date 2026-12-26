/**
 * ChainInkOptions client: oracle-free, physically settled, fully collateralised options on wrapped xStocks.
 * Strikes and premiums are USDG per ONE whole share; sizes are in tokens (18-decimal wrapped xStocks).
 */
import { formatUnits, parseAbi, parseUnits } from 'viem';
import optionsAbi from '../abi/ChainInkOptions.json' with { type: 'json' };
import { CONTRACTS } from '../config/contracts.js';
import { EQUITY_BY_ADDRESS, EQUITY_BY_SYMBOL, USDG } from '../config/ink.js';
import { publicClient as defaultClient } from '../lib/chain.js';

export const OPTIONS_ABI = optionsAbi;
const ERC20 = parseAbi([
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
]);

const addr = (override) => override || CONTRACTS.options;
const need = (a) => { if (!a) throw new Error('The options contract is not deployed on this network yet.'); return a; };

/** Shape an on-chain Offer struct for the UI. */
function shape(id, o) {
  const eq = EQUITY_BY_ADDRESS[o.underlying.toLowerCase()];
  const dec = eq?.decimals ?? 8;
  const n = (v, d) => Number(formatUnits(v, d));
  return {
    id: Number(id),
    writer: o.writer,
    underlying: o.underlying,
    symbol: eq?.symbol ?? 'Unknown',
    decimals: dec,
    isCall: o.isCall,
    cancelled: o.cancelled,
    reclaimed: o.reclaimed,
    expiry: Number(o.expiry),
    strike: n(o.strike, USDG.decimals),
    premium: n(o.premium, USDG.decimals),
    amount: n(o.amount, dec),
    available: n(o.amount - o.sold, dec),
    sold: n(o.sold, dec),
    exercised: n(o.exercised, dec),
    outstanding: n(o.sold - o.exercised, dec),
    collateral: n(o.collateral, o.isCall ? dec : USDG.decimals),
    raw: o,
  };
}

/** Newest offers first (up to `limit`), plus the connected account's long positions and credits. */
export async function loadBook({ account, limit = 100, client = defaultClient, address } = {}) {
  const at = addr(address);
  if (!at) return { offers: [], positions: [], credits: [], feeBps: null, paused: null };
  const [[ids, list], feeBps, paused] = await Promise.all([
    client.readContract({ address: at, abi: optionsAbi, functionName: 'getOffers', args: [0n, BigInt(limit)] }),
    client.readContract({ address: at, abi: optionsAbi, functionName: 'feeBps' }),
    client.readContract({ address: at, abi: optionsAbi, functionName: 'paused' }),
  ]);
  const offers = ids.map((id, i) => shape(id, list[i]));
  let positions = [];
  let credits = [];
  if (account) {
    const longs = await client.multicall({
      contracts: ids.map((id) => ({ address: at, abi: optionsAbi, functionName: 'longOf', args: [id, account] })),
      allowFailure: false,
    });
    positions = offers
      .map((o, i) => ({ ...o, long: Number(formatUnits(longs[i], o.decimals)), longRaw: longs[i] }))
      .filter((o) => o.longRaw > 0n);
    const tokens = [USDG, ...Object.values(EQUITY_BY_SYMBOL)];
    const amounts = await client.multicall({
      contracts: tokens.map((t) => ({ address: at, abi: optionsAbi, functionName: 'credit', args: [t.address, account] })),
      allowFailure: false,
    });
    credits = tokens.map((t, i) => ({ token: t, raw: amounts[i], amount: Number(formatUnits(amounts[i], t.decimals)) })).filter((c) => c.raw > 0n);
  }
  return { offers, positions, credits, feeBps: Number(feeBps), paused };
}

async function ensureAllowance({ token, amount, walletClient, client, spender, onStatus }) {
  const owner = walletClient.account.address;
  const bal = await client.readContract({ address: token.address, abi: ERC20, functionName: 'balanceOf', args: [owner] });
  if (bal < amount) throw new Error(`Not enough ${token.symbol}: need ${formatUnits(amount, token.decimals)}, have ${formatUnits(bal, token.decimals)}.`);
  const cur = await client.readContract({ address: token.address, abi: ERC20, functionName: 'allowance', args: [owner, spender] });
  if (cur >= amount) return null;
  onStatus?.(`Approve exactly ${formatUnits(amount, token.decimals)} ${token.symbol} in your wallet…`);
  const hash = await walletClient.writeContract({ address: token.address, abi: ERC20, functionName: 'approve', args: [spender, amount] });
  onStatus?.('Waiting for the approval to confirm…');
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error('The approval reverted.');
  return hash;
}

async function send({ walletClient, client, address, functionName, args, onStatus }) {
  const account = walletClient.account;
  // Simulate first: reverts surface with the contract's error name before any gas is spent.
  const { request } = await client.simulateContract({ account, address, abi: optionsAbi, functionName, args });
  onStatus?.('Confirm in your wallet…');
  const hash = await walletClient.writeContract(request);
  onStatus?.('Waiting for confirmation…');
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error('The transaction reverted on-chain.');
  return { hash, receipt: r };
}

const ceilDiv = (a, b) => (a === 0n ? 0n : (a - 1n) / b + 1n);

/** Collateral a writer locks: shares for a call, strike x size in USDG (rounded up) for a put. */
export function collateralFor({ symbol, isCall, strike, size }) {
  const eq = EQUITY_BY_SYMBOL[symbol];
  const amount = parseUnits(String(size), eq.decimals);
  const strikeRaw = parseUnits(String(strike), USDG.decimals);
  return isCall
    ? { token: eq, raw: amount }
    : { token: USDG, raw: ceilDiv(amount * strikeRaw, 10n ** BigInt(eq.decimals)) };
}

export async function writeOffer({ symbol, isCall, strike, premium, size, expiry, walletClient, client = defaultClient, address, onStatus }) {
  const at = need(addr(address));
  const eq = EQUITY_BY_SYMBOL[symbol];
  const amount = parseUnits(String(size), eq.decimals);
  const strikeRaw = parseUnits(String(strike), USDG.decimals);
  const premiumRaw = parseUnits(String(premium), USDG.decimals);
  if (amount <= 0n || strikeRaw <= 0n) throw new Error('Enter a size and a strike above zero.');
  const col = collateralFor({ symbol, isCall, strike, size });
  const approvalHash = await ensureAllowance({ token: col.token, amount: col.raw, walletClient, client, spender: at, onStatus });
  const res = await send({ walletClient, client, address: at, functionName: 'write', args: [eq.address, isCall, strikeRaw, BigInt(expiry), amount, premiumRaw], onStatus });
  return { ...res, approvalHash };
}

export async function buyOffer({ offer, size, walletClient, client = defaultClient, address, onStatus }) {
  const at = need(addr(address));
  const amount = parseUnits(String(size), offer.decimals);
  if (amount <= 0n) throw new Error('Enter a size above zero.');
  const [due] = await client.readContract({ address: at, abi: optionsAbi, functionName: 'quotePremium', args: [BigInt(offer.id), amount] });
  const approvalHash = due > 0n ? await ensureAllowance({ token: USDG, amount: due, walletClient, client, spender: at, onStatus }) : null;
  const res = await send({ walletClient, client, address: at, functionName: 'buy', args: [BigInt(offer.id), amount, due], onStatus });
  return { ...res, approvalHash };
}

export async function exerciseOffer({ offer, size, walletClient, client = defaultClient, address, onStatus }) {
  const at = need(addr(address));
  const amount = parseUnits(String(size), offer.decimals);
  if (amount <= 0n) throw new Error('Enter a size above zero.');
  const value = await client.readContract({ address: at, abi: optionsAbi, functionName: 'quoteExercise', args: [BigInt(offer.id), amount] });
  // Call: holder pays the strike in USDG. Put: holder delivers the shares.
  const pay = offer.isCall ? { token: USDG, raw: value } : { token: EQUITY_BY_ADDRESS[offer.underlying.toLowerCase()], raw: amount };
  const approvalHash = await ensureAllowance({ token: pay.token, amount: pay.raw, walletClient, client, spender: at, onStatus });
  const res = await send({ walletClient, client, address: at, functionName: 'exercise', args: [BigInt(offer.id), amount], onStatus });
  return { ...res, approvalHash };
}

export const cancelOffer = ({ offer, walletClient, client = defaultClient, address, onStatus }) =>
  send({ walletClient, client, address: need(addr(address)), functionName: 'cancel', args: [BigInt(offer.id)], onStatus });

export const reclaimOffer = ({ offer, walletClient, client = defaultClient, address, onStatus }) =>
  send({ walletClient, client, address: need(addr(address)), functionName: 'reclaim', args: [BigInt(offer.id)], onStatus });

export const withdrawCredit = ({ token, walletClient, client = defaultClient, address, onStatus }) =>
  send({ walletClient, client, address: need(addr(address)), functionName: 'withdraw', args: [token.address], onStatus });

/** Upcoming Friday 20:00 UTC expiries (after US close), skipping any less than 2 hours away. */
export function expiryChoices(count = 6, now = Date.now()) {
  const out = [];
  const d = new Date(now);
  d.setUTCHours(20, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + ((5 - d.getUTCDay() + 7) % 7));
  while (out.length < count) {
    if (d.getTime() - now > 2 * 3600e3) out.push(Math.floor(d.getTime() / 1000));
    d.setUTCDate(d.getUTCDate() + 7);
  }
  return out;
}
