/**
 * Server-side market data (Vercel functions + local dev server). Never runs in the browser.
 * Provider: Alpaca when ALPACA_API_KEY_ID + ALPACA_API_SECRET_KEY are set, otherwise Yahoo Finance.
 * Prices are exchange prices for the underlying stocks, not on-chain token prices.
 */
import { alpaca, alpacaConfigured } from './providers/alpaca.js';
import { yahoo } from './providers/yahoo.js';

// The stocks with an EQX token on Elysium (see src/config/elysium.js).
export const SYMBOLS = [
  ['TSLA', 'Tesla'], ['NVDA', 'NVIDIA'], ['AAPL', 'Apple'], ['MSFT', 'Microsoft'],
  ['AMZN', 'Amazon'], ['META', 'Meta Platforms'], ['GOOGL', 'Alphabet'], ['SPY', 'S&P 500 ETF'],
];

// Alpaca first when keys are set; if Alpaca fails (bad or revoked keys, outage, rate limit) fall back
// to Yahoo so prices never go dark. The failure is logged server-side and reported as `warning`.
const providers = () => (alpacaConfigured() ? [alpaca, yahoo] : [yahoo]);

async function withFallback(fn) {
  let firstError;
  for (const p of providers()) {
    try {
      const out = await fn(p);
      return { p, out, warning: p !== alpaca && firstError ? `Alpaca unavailable (${firstError.message}); using ${p.name}` : null };
    } catch (e) {
      if (p === alpaca) { console.error('[markets] Alpaca failed, falling back:', e.message); }
      firstError = firstError || e;
    }
  }
  throw firstError;
}

const cache = new Map();
function cached(key, ttl, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.promise;
  const promise = fn().catch((e) => { cache.delete(key); throw e; });
  cache.set(key, { at: Date.now(), promise });
  return promise;
}

export function getMarkets() {
  return cached('m', 15_000, async () => {
    const { p, out, warning } = await withFallback(async (prov) => {
      const markets = await prov.quotes(SYMBOLS);
      if (!markets.length) throw new Error('No market data returned');
      return markets;
    });
    return { source: p.name, markets: out, updatedAt: new Date().toISOString(), ...(warning ? { warning } : {}) };
  });
}

export function getHistory(symbol, rangeKey = '1D') {
  const sym = String(symbol || '').toUpperCase();
  if (!SYMBOLS.some(([s]) => s === sym)) return Promise.reject(Object.assign(new Error('Unknown symbol'), { status: 404 }));
  return cached(`h:${sym}:${rangeKey}`, 30_000, async () => {
    const { p, out } = await withFallback((prov) => prov.history(sym, rangeKey));
    return { source: p.name, candles: out };
  });
}

/** Plain Node (req, res) handler shared by Vercel and the Vite dev server. */
export async function handle(pathname, query, res) {
  const send = (status, body) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', status === 200 ? 's-maxage=15, stale-while-revalidate=30' : 'no-store');
    res.end(JSON.stringify(body));
  };
  try {
    const parts = pathname.replace(/^\/?(api\/)?/, '').split('/').filter(Boolean);
    if (parts[0] !== 'markets') return send(404, { error: 'Not found' });
    if (parts.length === 1) return send(200, await getMarkets());
    if (parts.length === 3 && parts[2] === 'history') return send(200, await getHistory(parts[1], query.get('range') || '1D'));
    return send(404, { error: 'Not found' });
  } catch (e) {
    send(e.status || 502, { error: e.message });
  }
}
