import { useEffect, useState } from 'react';
import { EQUITY_BY_SYMBOL, USDG } from '../config/ink';
import { NETWORK, explorerTxUrl } from '../config/network';
import { useNetworkStatus, useOnchainPrices } from '../hooks/useData';
import { useWallet } from '../hooks/useWallet';
import { txError, walletClientFor } from '../lib/chain';
import { executeSwap, quoteSwap } from '../services/trade';
import { fmtNum, fmtUsd } from '../utils/format';
import { DemoBadge } from './DemoBadge';

const SLIPPAGES = [0.5, 1, 2];

/** Spot trading through the live Uniswap v3 pool. Every number shown here comes from the chain. */
export function TradePanel({ markets = [], symbol, onSymbol, demo }) {
  const wallet = useWallet();
  const net = useNetworkStatus();
  const pools = useOnchainPrices();
  const [side, setSide] = useState('buy');
  const [amount, setAmount] = useState('');
  const [slippage, setSlippage] = useState(1);
  const [custom, setCustom] = useState('');
  const [quote, setQuote] = useState(null);
  const [quoting, setQuoting] = useState(false);
  const [quoteErr, setQuoteErr] = useState(null);
  const [preview, setPreview] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [txErr, setTxErr] = useState(null);
  const [done, setDone] = useState(null);

  const stock = EQUITY_BY_SYMBOL[symbol];
  const market = markets.find((m) => m.symbol === symbol);
  const poolPrice = pools.data?.[symbol]?.price;
  const slip = custom ? Math.min(50, Math.max(0.01, Number(custom) || 0)) : slippage;
  const inUnit = side === 'buy' ? USDG.symbol : symbol;
  const outUnit = side === 'buy' ? symbol : USDG.symbol;
  const invalid = amount !== '' && !(Number(amount) > 0);

  useEffect(() => { setAmount(''); setQuote(null); setQuoteErr(null); setTxErr(null); }, [symbol, side]);

  // Debounced on-chain quote; refreshed every 15s while the amount stays the same.
  useEffect(() => {
    if (!stock || !(Number(amount) > 0)) { setQuote(null); setQuoteErr(null); return undefined; }
    let alive = true;
    const run = () => {
      setQuoting(true);
      quoteSwap({ symbol, side, amount, slippagePct: slip })
        .then((q) => { if (alive) { setQuote(q); setQuoteErr(null); } })
        .catch((e) => { if (alive) { setQuote(null); setQuoteErr(txError(e)); } })
        .finally(() => alive && setQuoting(false));
    };
    const t = setTimeout(run, 350);
    const i = setInterval(run, 15000);
    return () => { alive = false; clearTimeout(t); clearInterval(i); };
  }, [symbol, side, amount, slip, stock]);

  let cta = { label: side === 'buy' ? `Buy ${symbol}` : `Sell ${symbol}`, action: () => { setTxErr(null); setDone(null); setPreview(true); }, disabled: !quote || invalid || quoting };
  if (!wallet.isConnected) cta = { label: 'Connect wallet', action: () => wallet.connect(), disabled: false };
  else if (wallet.wrongNetwork) cta = { label: `Switch to ${NETWORK.name}`, action: wallet.switchNetwork, disabled: false };

  const confirm = async () => {
    setSubmitting(true);
    setTxErr(null);
    try {
      const walletClient = walletClientFor(wallet.provider, wallet.address);
      const res = await executeSwap({ symbol, side, quote, walletClient, onStatus: setStatusText });
      setDone({ ...res, side, symbol, paid: Number(amount), inUnit, outUnit });
      setAmount('');
    } catch (e) {
      setTxErr(txError(e));
    } finally {
      setSubmitting(false);
      setStatusText('');
    }
  };

  const gas = quote?.gas && net.data?.gasPriceWei ? Number(quote.gas * 2n * net.data.gasPriceWei) / 1e18 : null; // quoter gas x2 for router overhead

  return (
    <section className="trade-panel" aria-label="Trade">
      <div className="seg seg-wide" role="group" aria-label="Order side">
        <button className={side === 'buy' ? 'is-on is-buy' : ''} onClick={() => setSide('buy')} aria-pressed={side === 'buy'}>Buy</button>
        <button className={side === 'sell' ? 'is-on is-sell' : ''} onClick={() => setSide('sell')} aria-pressed={side === 'sell'}>Sell</button>
      </div>

      <label className="field">
        <span className="field-label">Asset</span>
        <select value={symbol} onChange={(e) => onSymbol(e.target.value)}>
          {markets.filter((m) => EQUITY_BY_SYMBOL[m.symbol]).map((m) => <option key={m.symbol} value={m.symbol}>{EQUITY_BY_SYMBOL[m.symbol].ticker} · {m.name}</option>)}
        </select>
      </label>

      <div className="trade-prices">
        <div><span>Pool price (Uniswap v3)</span><strong className="tabular">{poolPrice ? fmtUsd(poolPrice) : pools.error ? 'Unavailable' : '--'}</strong></div>
        <div><span>Exchange price {demo && <DemoBadge>Demo</DemoBadge>}</span><span className="tabular">{fmtUsd(market?.price)}</span></div>
      </div>

      <label className="field">
        <span className="field-label">You pay ({inUnit})</span>
        <div className={`field-amount${invalid ? ' is-invalid' : ''}`}>
          <input inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))} aria-invalid={invalid} />
          <span>{inUnit}</span>
        </div>
        {invalid && <span className="field-err">Enter an amount greater than zero.</span>}
        {quoteErr && <span className="field-err" role="alert">No quote: {quoteErr}</span>}
      </label>

      <div className="quote" aria-live="polite">
        <div><span>You receive (quoted)</span><strong className="tabular">{quote ? `${fmtNum(quote.receive, side === 'buy' ? 6 : 2)} ${outUnit}` : quoting ? 'Quoting…' : '--'}</strong></div>
        <div><span>Minimum after slippage</span><span className="tabular">{quote ? `${fmtNum(quote.minReceive, side === 'buy' ? 6 : 2)} ${outUnit}` : '--'}</span></div>
        <div><span>Execution price</span><span className="tabular">{quote ? fmtUsd(quote.execPrice) : '--'}</span></div>
        <div><span>Price impact + pool fee</span><span className={`tabular ${quote?.impactPct > 2 ? 'txt-down' : ''}`}>{quote?.impactPct != null ? `${quote.impactPct.toFixed(2)}%` : '--'}</span></div>
        <div><span>Network fee (est.)</span><span className="tabular">{gas != null ? `${gas.toFixed(6)} ${NETWORK.nativeCurrency.symbol}` : '--'}</span></div>
        <div className="quote-slip">
          <span>Slippage</span>
          <div className="seg seg-sm" role="group" aria-label="Slippage tolerance">
            {SLIPPAGES.map((s) => (
              <button key={s} className={!custom && slippage === s ? 'is-on' : ''} onClick={() => { setCustom(''); setSlippage(s); }}>{s}%</button>
            ))}
            <input className="slip-input" inputMode="decimal" placeholder="Custom" value={custom} onChange={(e) => setCustom(e.target.value.replace(/[^0-9.]/g, ''))} aria-label="Custom slippage percent" />
          </div>
        </div>
      </div>

      <button className={`btn btn-gold btn-block btn-lg ${side === 'sell' && wallet.isConnected && !wallet.wrongNetwork ? 'btn-sell' : ''}`} onClick={cta.action} disabled={cta.disabled}>{cta.label}</button>
      <p className="note">Routed through Uniswap’s own v3 contracts on {NETWORK.name}. You approve the exact amount of this trade for Uniswap’s SwapRouter02, then confirm the swap.</p>

      {preview && (
        <div className="modal-scrim" onClick={() => !submitting && setPreview(false)}>
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="preview-title" onClick={(e) => e.stopPropagation()}>
            {done ? (
              <>
                <h2 id="preview-title">Trade settled</h2>
                <p>You paid <strong>{fmtNum(done.paid, 6)} {done.inUnit}</strong> and received <strong>{fmtNum(done.received, 6)} {done.outUnit}</strong> on {NETWORK.name}.</p>
                <a className="tx-link" href={explorerTxUrl(done.hash)} target="_blank" rel="noreferrer">View transaction ↗</a>
                <button className="btn btn-gold btn-block btn-lg" onClick={() => { setPreview(false); setDone(null); }}>Close</button>
              </>
            ) : quote ? (
              <>
                <h2 id="preview-title">Review {side === 'buy' ? 'purchase' : 'sale'}</h2>
                <div className="quote">
                  <div><span>You pay</span><strong className="tabular">{fmtNum(Number(amount), 6)} {inUnit}</strong></div>
                  <div><span>You receive (quoted)</span><strong className="tabular">{fmtNum(quote.receive, 6)} {outUnit}</strong></div>
                  <div><span>Minimum received</span><span className="tabular">{fmtNum(quote.minReceive, 6)} {outUnit}</span></div>
                  <div><span>Execution price</span><span className="tabular">{fmtUsd(quote.execPrice)}</span></div>
                  <div><span>Token</span><span>{stock.ticker} (wrapped xStock, {stock.decimals} decimals)</span></div>
                  <div><span>Network</span><span>{NETWORK.name}</span></div>
                </div>
                {statusText && <p className="note note-live">{statusText}</p>}
                {txErr && <p className="field-err" role="alert">{txErr}</p>}
                <button className="btn btn-gold btn-block btn-lg" onClick={confirm} disabled={submitting}>{submitting ? (statusText || 'Confirm in your wallet…') : 'Confirm trade'}</button>
                <button className="btn btn-quiet btn-block" disabled={submitting} onClick={() => setPreview(false)}>Back</button>
              </>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}
