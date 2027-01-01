// ChainInk keeper: the off-chain bot that runs the scheduled jobs.
//
//   npm run keeper            run forever, one pass every KEEPER_INTERVAL_SECONDS (default 300)
//   npm run keeper -- --once  run one pass and exit (for cron / GitHub Actions)
//   npm run keeper -- --dry   read everything and print what it would do, send nothing
//
// Jobs, in order, each pass:
//   1. prices      push the price of each wrapped xStock to ChainInkOracle: the exchange price of one
//                  share times the wrapper's on-chain xStock ratio (convertToAssets). Skipped if it is
//                  outside the oracle's band around the Uniswap pool price.
//   2. settlement  after a Friday 21:00 UTC expiry, record each stock's settlement price
//   3. vaults      close finished rounds, process deposit / withdrawal queues, start next week's
//                  covered call (strike and premium below)
//   4. fees        ChainInkFeeSplitter.split(): half of all fees streamed to stakers, the rest to the buyback
//   5. buyback     once the ChainInk token is set, buy it with the buyback's USDG and burn it
//
// .env:
//   KEEPER_PRIVATE_KEY      required (never DEPLOYER_PRIVATE_KEY). Needs a little ETH on Ink for gas.
//   ALPACA_API_KEY_ID / ALPACA_API_SECRET_KEY   exchange prices (Yahoo is used if absent)
//   VAULT_OTM_BPS           strike distance above the price, default 800 (8%)
//   VAULT_IV                implied volatility used to price the premium, default 0.45
//   VAULT_PREMIUM_DISCOUNT  ask this fraction of the model price so buyers bite, default 0.9
//   SPLIT_MIN_USDG          only split fees when at least this much USDG is waiting, default 5
//   BUYBACK_MIN_USDG        only buy back when at least this much USDG is waiting, default 25
//   BUYBACK_MAX_IMPACT_BPS  smaller buys until price impact is below this, default 200 (2%)
import fs from 'node:fs';
import path from 'node:path';
import { createPublicClient, createWalletClient, formatUnits, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadEnv, getNetwork, recordPath } from '../contracts/ink.config.mjs';
import { EQUITIES, USDG } from '../src/config/ink.js';
import { getMarkets } from '../api/_lib/quotes.js';

loadEnv();
const NET = getNetwork();
const ONCE = process.argv.includes('--once');
const DRY = process.argv.includes('--dry');
const INTERVAL = Number(process.env.KEEPER_INTERVAL_SECONDS || 300) * 1000;
const OTM_BPS = Number(process.env.VAULT_OTM_BPS || 800);
const IV = Number(process.env.VAULT_IV || 0.45);
const DISCOUNT = Number(process.env.VAULT_PREMIUM_DISCOUNT || 0.9);
const SPLIT_MIN = BigInt(Math.round(Number(process.env.SPLIT_MIN_USDG || 5) * 10 ** USDG.decimals));
const MAX_IMPACT = Number(process.env.BUYBACK_MAX_IMPACT_BPS || 200);
const BUYBACK_MIN = BigInt(Math.round(Number(process.env.BUYBACK_MIN_USDG || process.env.BUYBACK_MIN_USDC || 25) * 10 ** USDG.decimals));

const recPath = path.resolve(recordPath(NET.chainId));
if (!fs.existsSync(recPath)) { console.log(`ChainInk is not deployed on ${NET.name} yet (${recordPath(NET.chainId)} is missing). Nothing to do.`); process.exit(0); }
const record = JSON.parse(fs.readFileSync(recPath, 'utf8'));
const C = record.contracts;
if (!C.oracle || !C.buyback || !C.cashOptions || !C.splitter) { console.error('The ChainInk contracts are not fully deployed yet (npm run deploy:all).'); process.exit(1); }
const abi = (n) => JSON.parse(fs.readFileSync(path.resolve(`contracts/compiled/${n}.json`), 'utf8')).abi;
const A = { oracle: abi('ChainInkOracle'), cash: abi('ChainInkCashOptions'), vault: abi('ChainInkCallVault'), buyback: abi('ChainBuyback'), opt: abi('ChainInkOptions'), splitter: abi('ChainInkFeeSplitter') };
const ERC20 = [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }];
const WRAPPER = [{ type: 'function', name: 'convertToAssets', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'uint256' }] }];
const ONE = 10n ** 18n;

const key = process.env.KEEPER_PRIVATE_KEY;
if (!key) { console.error('KEEPER_PRIVATE_KEY is not set.'); process.exit(1); }
const account = privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`);
// Public RPCs rate-limit bursts: batch parallel reads into one multicall and retry with backoff.
const pub = createPublicClient({ chain: NET.chain, transport: http(NET.rpcUrl, { retryCount: 6, retryDelay: 2000, batch: { wait: 50 } }), batch: { multicall: { wait: 50 } } });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const wallet = createWalletClient({ account, chain: NET.chain, transport: http(NET.rpcUrl) });

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
let failures = 0; // any failed step makes a --once run exit non-zero, so GitHub shows it red
const read = (address, name, functionName, args = []) => pub.readContract({ address, abi: A[name], functionName, args });

async function send(label, address, name, functionName, args = []) {
  if (DRY) { log(`[dry] ${label}`); return; }
  const { request } = await pub.simulateContract({ account, address, abi: A[name], functionName, args });
  const hash = await wallet.writeContract(request);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${label} reverted (${hash})`);
  log(`✓ ${label}  ${hash}`);
}

// ─── 1 + 2: prices and settlement ─────────────────────────────────────────────

/** Price of ONE wrapped token in USDG units: share price x xStocks per wrapped token (read on-chain). */
async function exchangePrices() {
  const { markets, source } = await getMarkets();
  const out = {};
  for (const m of markets) {
    const eq = EQUITIES.find((e) => e.symbol === m.symbol);
    if (!eq || !(m.price > 0)) continue;
    const perShare = BigInt(Math.round(m.price * 10 ** USDG.decimals));
    const ratio = await pub.readContract({ address: eq.address, abi: WRAPPER, functionName: 'convertToAssets', args: [ONE] });
    if (ratio < ONE / 2n || ratio > ONE * 2n) throw new Error(`${eq.ticker}: implausible xStock ratio ${formatUnits(ratio, 18)}`);
    out[m.symbol] = (perShare * ratio) / ONE;
  }
  return { prices: out, source };
}

async function inBand(eq, price, maxDev) {
  const pool = await read(C.oracle, 'oracle', 'poolPrice', [eq.address]);
  const diff = price > pool ? price - pool : pool - price;
  const ok = diff * 10_000n <= (pool * BigInt(maxDev) * 95n) / 100n; // 5% safety margin inside the band
  if (!ok) log(`! ${eq.symbol}: exchange ${formatUnits(price, USDG.decimals)} vs pool ${formatUnits(pool, USDG.decimals)} is outside the band, skipped`);
  return ok;
}

async function pushPrices(prices, maxDev, now) {
  const toks = [];
  const vals = [];
  for (const eq of EQUITIES) {
    const p = prices[eq.symbol];
    if (!p) continue;
    // Skip unchanged prices (< 0.2% move) that are younger than 30 minutes: saves gas, stays fresh.
    const [last, at] = await read(C.oracle, 'oracle', 'latest', [eq.address]);
    const moved = last === 0n || (p > last ? p - last : last - p) * 1000n > last * 2n;
    if (!moved && now - at < 1800n) continue;
    if (!(await inBand(eq, p, maxDev))) continue;
    toks.push(eq.address);
    vals.push(p);
  }
  if (toks.length) await send(`prices: ${toks.length} stocks`, C.oracle, 'oracle', 'pushPrices', [toks, vals]);
}

async function settle(prices, maxDev, now) {
  const anchor = 1n * 86400n + 21n * 3600n;
  const week = 7n * 86400n;
  const lastExpiry = anchor + ((now - anchor) / week) * week;
  const window = await read(C.oracle, 'oracle', 'SETTLE_WINDOW');
  if (now < lastExpiry + 15n * 60n || now > lastExpiry + window) return; // wait 15 min after the close
  const toks = [];
  const vals = [];
  for (const eq of EQUITIES) {
    if ((await read(C.oracle, 'oracle', 'settlementPrice', [eq.address, lastExpiry])) !== 0n) continue;
    const p = prices[eq.symbol];
    if (!p || !(await inBand(eq, p, maxDev))) continue;
    toks.push(eq.address);
    vals.push(p);
  }
  if (toks.length) await send(`settlement ${new Date(Number(lastExpiry) * 1000).toISOString().slice(0, 10)}: ${toks.length} stocks`, C.oracle, 'oracle', 'recordSettlement', [lastExpiry, toks, vals]);
}

// ─── 3: vaults ────────────────────────────────────────────────────────────────

const normCdf = (x) => {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp((-x * x) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
};
const callPrice = (S, K, years, vol) => {
  const d1 = (Math.log(S / K) + 0.5 * vol * vol * years) / (vol * Math.sqrt(years));
  return S * normCdf(d1) - K * normCdf(d1 - vol * Math.sqrt(years));
};
const niceStrike = (x) => { const step = x >= 500 ? 5 : x >= 100 ? 1 : x >= 20 ? 0.5 : 0.1; return Math.ceil(x / step) * step; };

async function runVault(sym, vault, now) {
  const eq = EQUITIES.find((e) => e.symbol === sym);
  const [active, needsProcess, pendDep, pendWd] = await Promise.all([
    read(vault, 'vault', 'roundActive'), read(vault, 'vault', 'needsProcess'),
    read(vault, 'vault', 'pendingDeposits'), read(vault, 'vault', 'pendingWithdrawShares'),
  ]);
  if (active) {
    const id = await read(vault, 'vault', 'activeOffer');
    const [state] = await read(C.cashOptions, 'cash', 'status', [id]);
    if (state >= 2) await send(`${sym} vault: close round`, vault, 'vault', 'closeRound');
    return;
  }
  if (needsProcess || pendDep > 0n || pendWd > 0n) {
    await send(`${sym} vault: process queues`, vault, 'vault', 'processRound');
  }
  const [price, updatedAt] = await read(C.oracle, 'oracle', 'latest', [eq.address]);
  const [minOtm, minPrem, maxAge] = await Promise.all([read(vault, 'vault', 'minOtmBps'), read(vault, 'vault', 'minPremiumBps'), read(vault, 'vault', 'maxPriceAge')]);
  if (price === 0n || now > updatedAt + BigInt(maxAge)) { log(`! ${sym} vault: no fresh oracle price, not starting a round`); return; }
  const free = (await pub.readContract({ address: eq.address, abi: ERC20, functionName: 'balanceOf', args: [vault] })) - (await read(vault, 'vault', 'pendingDeposits')) - (await read(vault, 'vault', 'reservedAssets'));
  if (free <= 0n) return;

  const S = Number(price) / 10 ** USDG.decimals;
  const otm = Math.max(OTM_BPS, Number(minOtm) + 50) / 10_000;
  const K = niceStrike(S * (1 + otm));
  const expiry = await read(C.oracle, 'oracle', 'nextExpiry', [now + 86400n]);
  const years = Math.max(1, Number(expiry - now)) / (365 * 86400);
  const floor = (K * Number(minPrem)) / 10_000;
  const premium = Math.max(callPrice(S, K, years, IV) * DISCOUNT, floor * 1.01);
  const strikeRaw = BigInt(Math.round(K * 10 ** USDG.decimals));
  const premiumRaw = BigInt(Math.ceil(premium * 10 ** USDG.decimals));
  await send(`${sym} vault: write ${formatUnits(free, eq.decimals)} ${sym} calls, strike ${K}, premium ${premium.toFixed(2)}`, vault, 'vault', 'startRound', [strikeRaw, premiumRaw]);
}

// ─── 4: fees ──────────────────────────────────────────────────────────────────

async function fees() {
  const pending = await read(C.splitter, 'splitter', 'pending');
  if (pending < SPLIT_MIN) return;
  await send(`fees: split ${formatUnits(pending, USDG.decimals)} USDG between stakers and the buyback`, C.splitter, 'splitter', 'split', []);
}

// ─── 5: buyback ───────────────────────────────────────────────────────────────

async function buyback() {
  const chain = await read(C.buyback, 'buyback', 'chain');
  if (chain === '0x0000000000000000000000000000000000000000') return;
  const bal = await pub.readContract({ address: USDG.address, abi: ERC20, functionName: 'balanceOf', args: [C.buyback] });
  if (bal < BUYBACK_MIN) return;
  const maxPer = await read(C.buyback, 'buyback', 'maxPerBuy');
  const q = async (amt) => (await pub.simulateContract({ account, address: C.buyback, abi: A.buyback, functionName: 'quote', args: [amt] })).result;
  // Keep price impact under BUYBACK_MAX_IMPACT_BPS: compare the rate against a 1 USDG probe and halve
  // the buy until it fits. Thin pools get many small buys instead of one bad one.
  const probe = 10n ** BigInt(USDG.decimals);
  const ref = await q(probe);
  let amount = bal < maxPer ? bal : maxPer;
  let quote = await q(amount);
  while (amount > BUYBACK_MIN && quote * probe * 10_000n < ref * amount * BigInt(10_000 - MAX_IMPACT)) { amount /= 2n; quote = await q(amount); }
  if (quote * probe * 10_000n < ref * amount * BigInt(10_000 - MAX_IMPACT)) { log(`buyback: price impact above ${MAX_IMPACT / 100}% even at ${formatUnits(amount, USDG.decimals)} USDG; waiting for liquidity`); return; }
  const minOut = (quote * 995n) / 1000n;
  await send(`buyback: ${formatUnits(amount, USDG.decimals)} USDG -> burn ~${formatUnits(quote, 18)} tokens`, C.buyback, 'buyback', 'buyAndBurn', [amount, minOut]);
}

// ─── Loop ─────────────────────────────────────────────────────────────────────

async function pass() {
  const keeperOnChain = await read(C.oracle, 'oracle', 'keeper');
  if (keeperOnChain.toLowerCase() !== account.address.toLowerCase()) throw new Error(`This key (${account.address}) is not the oracle's keeper (${keeperOnChain}).`);
  const gas = await pub.getBalance({ address: account.address });
  if (gas === 0n) throw new Error(`The keeper wallet ${account.address} has no ETH for gas. Send it a little ETH on ${NET.name}.`);
  const maxDev = Number(await read(C.oracle, 'oracle', 'maxDeviationBps'));
  const now = (await pub.getBlock()).timestamp; // chain time, not the machine clock
  const step = async (name, fn) => { try { await fn(); } catch (e) { failures++; log(`✗ ${name}: ${(e.shortMessage || e.message).split('\n')[0]}${e.details ? ` (${String(e.details).slice(0, 120)})` : ''}`); } };

  let prices = {};
  await step('exchange prices', async () => { const r = await exchangePrices(); prices = r.prices; log(`prices from ${r.source}: ${Object.keys(prices).length} stocks`); });
  await step('push prices', () => pushPrices(prices, maxDev, now));
  await step('settlement', () => settle(prices, maxDev, now));
  for (const [sym, vault] of Object.entries(C.vaults || {})) { await step(`${sym} vault`, () => runVault(sym, vault, now)); await pause(1500); }
  await step('fees', fees);
  await step('buyback', buyback);
}

log(`keeper ${account.address} on ${NET.name}${DRY ? ' (dry run)' : ''}`);
do {
  await pass().catch((e) => { failures++; log(`✗ ${e.message}`); });
  if (ONCE && failures) process.exitCode = 1;
  if (!ONCE) failures = 0;
  if (!ONCE) await new Promise((r) => setTimeout(r, INTERVAL));
} while (!ONCE);
