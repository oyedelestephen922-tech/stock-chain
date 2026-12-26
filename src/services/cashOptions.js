/**
 * ChainInkCashOptions client: cash-settled weekly options, settled from the keeper's ChainInkOracle price.
 * Strikes and premiums are USDG per ONE whole share; sizes are shares.
 */
import { formatUnits, parseAbi, parseUnits } from 'viem';
import cashAbi from '../abi/ChainInkCashOptions.json' with { type: 'json' };
import oracleAbi from '../abi/ChainInkOracle.json' with { type: 'json' };
import { CONTRACTS } from '../config/contracts.js';
import { EQUITIES, EQUITY_BY_ADDRESS, EQUITY_BY_SYMBOL, USDG } from '../config/ink.js';
import { publicClient as defaultClient } from '../lib/chain.js';

const ERC20 = parseAbi([
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
]);
const STATES = ['Live', 'Awaiting settlement price', 'Settled', 'Void (premium refunded)'];
const need = () => { if (!CONTRACTS.cashOptions) throw new Error('Cash-settled options are not deployed yet.'); return CONTRACTS.cashOptions; };
const ceilDiv = (a, b) => (a === 0n ? 0n : (a - 1n) / b + 1n);

function shape(id, o, st) {
  const eq = EQUITY_BY_ADDRESS[o.underlying.toLowerCase()];
  const dec = eq?.decimals ?? 8;
  const n = (v, d) => Number(formatUnits(v, d));
  return {
    id: Number(id), writer: o.writer, underlying: o.underlying, symbol: eq?.symbol ?? '?', decimals: dec,
    isCall: o.isCall, cancelled: o.cancelled, writerSettled: o.writerSettled, expiry: Number(o.expiry),
    strike: n(o.strike, 6), premium: n(o.premium, 6), amount: n(o.amount, dec), sold: n(o.sold, dec),
    available: n(o.amount - o.sold, dec), collateral: n(o.collateral, o.isCall ? dec : 6),
    state: st ? Number(st[0]) : 0, stateLabel: STATES[st ? Number(st[0]) : 0], settlement: st && st[1] ? n(st[1], 6) : null,
  };
}

/** Offers (newest first), the account's positions and withdrawable credits, oracle prices. */
export async function loadCashBook({ account, limit = 100, client = defaultClient } = {}) {
  const at = CONTRACTS.cashOptions;
  if (!at) return { offers: [], positions: [], credits: [], feeBps: null, paused: null, oracle: {} };
  const [[ids, list], feeBps, paused] = await Promise.all([
    client.readContract({ address: at, abi: cashAbi, functionName: 'getOffers', args: [0n, BigInt(limit)] }),
    client.readContract({ address: at, abi: cashAbi, functionName: 'feeBps' }),
    client.readContract({ address: at, abi: cashAbi, functionName: 'paused' }),
  ]);
  const statuses = ids.length
    ? await client.multicall({ contracts: ids.map((id) => ({ address: at, abi: cashAbi, functionName: 'status', args: [id] })), allowFailure: false })
    : [];
  const offers = ids.map((id, i) => shape(id, list[i], statuses[i]));
  const oracle = await loadOraclePrices({ client });
  let positions = [];
  let credits = [];
  if (account) {
    const longs = ids.length
      ? await client.multicall({ contracts: ids.map((id) => ({ address: at, abi: cashAbi, functionName: 'longOf', args: [id, account] })), allowFailure: false })
      : [];
    positions = offers.map((o, i) => ({ ...o, long: Number(formatUnits(longs[i], o.decimals)), longRaw: longs[i] })).filter((o) => o.longRaw > 0n);
    const tokens = [USDG, ...EQUITIES];
    const amts = await client.multicall({ contracts: tokens.map((t) => ({ address: at, abi: cashAbi, functionName: 'credit', args: [t.address, account] })), allowFailure: false });
    credits = tokens.map((t, i) => ({ token: t, raw: amts[i], amount: Number(formatUnits(amts[i], t.decimals)) })).filter((c) => c.raw > 0n);
  }
  return { offers, positions, credits, feeBps: Number(feeBps), paused, oracle };
}

/** Keeper prices from ChainInkOracle: { SYMBOL: { price, updatedAt } }. */
export async function loadOraclePrices({ client = defaultClient } = {}) {
  if (!CONTRACTS.oracle) return {};
  const res = await client.multicall({ contracts: EQUITIES.map((e) => ({ address: CONTRACTS.oracle, abi: oracleAbi, functionName: 'latest', args: [e.address] })), allowFailure: true });
  const out = {};
  EQUITIES.forEach((e, i) => {
    if (res[i].status === 'success' && res[i].result[0] > 0n) out[e.symbol] = { price: Number(formatUnits(res[i].result[0], 6)), updatedAt: Number(res[i].result[1]) };
  });
  return out;
}

async function ensure({ token, amount, walletClient, client, spender, onStatus }) {
  const owner = walletClient.account.address;
  const bal = await client.readContract({ address: token.address, abi: ERC20, functionName: 'balanceOf', args: [owner] });
  if (bal < amount) throw new Error(`Not enough ${token.symbol}: need ${formatUnits(amount, token.decimals)}, have ${formatUnits(bal, token.decimals)}.`);
  const cur = await client.readContract({ address: token.address, abi: ERC20, functionName: 'allowance', args: [owner, spender] });
  if (cur >= amount) return;
  onStatus?.(`Approve exactly ${formatUnits(amount, token.decimals)} ${token.symbol} in your wallet…`);
  const hash = await walletClient.writeContract({ address: token.address, abi: ERC20, functionName: 'approve', args: [spender, amount] });
  onStatus?.('Waiting for the approval to confirm…');
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error('The approval reverted.');
}

async function send({ walletClient, client, functionName, args, onStatus }) {
  const { request } = await client.simulateContract({ account: walletClient.account, address: need(), abi: cashAbi, functionName, args });
  onStatus?.('Confirm in your wallet…');
  const hash = await walletClient.writeContract(request);
  onStatus?.('Waiting for confirmation…');
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error('The transaction reverted on-chain.');
  return { hash };
}

export async function writeCash({ symbol, isCall, strike, premium, size, expiry, walletClient, client = defaultClient, onStatus }) {
  const eq = EQUITY_BY_SYMBOL[symbol];
  const amount = parseUnits(String(size), eq.decimals);
  const k = parseUnits(String(strike), 6);
  const col = isCall ? { token: eq, raw: amount } : { token: USDG, raw: ceilDiv(amount * k, 10n ** BigInt(eq.decimals)) };
  await ensure({ token: col.token, amount: col.raw, walletClient, client, spender: need(), onStatus });
  return send({ walletClient, client, functionName: 'write', args: [eq.address, isCall, k, BigInt(expiry), amount, parseUnits(String(premium), 6)], onStatus });
}

export async function buyCash({ offer, size, walletClient, client = defaultClient, onStatus }) {
  const amount = parseUnits(String(size), offer.decimals);
  const due = await client.readContract({ address: need(), abi: cashAbi, functionName: 'quotePremium', args: [BigInt(offer.id), amount] });
  if (due > 0n) await ensure({ token: USDG, amount: due, walletClient, client, spender: need(), onStatus });
  return send({ walletClient, client, functionName: 'buy', args: [BigInt(offer.id), amount, due], onStatus });
}

export const claimCash = ({ offer, walletClient, client = defaultClient, onStatus }) => send({ walletClient, client, functionName: 'claim', args: [BigInt(offer.id)], onStatus });
export const cancelCash = ({ offer, walletClient, client = defaultClient, onStatus }) => send({ walletClient, client, functionName: 'cancel', args: [BigInt(offer.id)], onStatus });
export const settleCashWriter = ({ offer, walletClient, client = defaultClient, onStatus }) => send({ walletClient, client, functionName: 'settleWriter', args: [BigInt(offer.id)], onStatus });
export const withdrawCash = ({ token, walletClient, client = defaultClient, onStatus }) => send({ walletClient, client, functionName: 'withdraw', args: [token.address], onStatus });

/** Weekly expiries used by the oracle: Fridays 21:00 UTC, at least an hour away. */
export function cashExpiries(count = 6, now = Date.now()) {
  const anchor = (86400 + 21 * 3600) * 1000;
  const week = 7 * 86400 * 1000;
  let t = anchor + Math.ceil((now + 3600e3 - anchor) / week) * week;
  const out = [];
  while (out.length < count) { out.push(Math.floor(t / 1000)); t += week; }
  return out;
}
