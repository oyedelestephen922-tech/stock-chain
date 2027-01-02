import { useCallback, useEffect, useMemo, useState } from 'react';
import { CONTRACTS } from '../config/contracts';
import { EQUITIES, EQUITY_BY_SYMBOL } from '../config/ink';
import { NETWORK, explorerAddressUrl, explorerTxUrl } from '../config/network';
import { useWallet } from '../hooks/useWallet';
import { txError, walletClientFor } from '../lib/chain';
import { buyCash, cancelCash, cashExpiries, claimCash, loadCashBook, settleCashWriter, withdrawCash, writeCash } from '../services/cashOptions';
import { fmtNum, fmtUsd, shortAddress } from '../utils/format';

const TABS = [['buy', 'Buy options'], ['write', 'Write options'], ['mine', 'My positions']];
const fmtDate = (ts) => new Date(ts * 1000).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
const same = (a, b) => a && b && a.toLowerCase() === b.toLowerCase();
const roundStrike = (p) => (p >= 200 ? Math.round(p / 5) * 5 : p >= 50 ? Math.round(p) : Math.round(p * 10) / 10);

/** Cash-settled weekly options: settled automatically from the keeper's oracle price at Friday 21:00 UTC. */
export function CashOptionsSection() {
  const wallet = useWallet();
  const [tab, setTab] = useState('buy');
  const [symbol, setSymbol] = useState('SPY');
  const [isCall, setIsCall] = useState(true);
  const [book, setBook] = useState({ offers: [], positions: [], credits: [], feeBps: null, paused: null, oracle: {} });
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(null);
  const [result, setResult] = useState(null);
  const deployed = Boolean(CONTRACTS.cashOptions);
  const oracle = book.oracle[symbol];

  const refresh = useCallback(async () => {
    if (!deployed) return;
    try { setBook(await loadCashBook({ account: wallet.address })); setErr(null); } catch (e) { setErr(txError(e)); }
  }, [deployed, wallet.address]);
  useEffect(() => { refresh(); const t = setInterval(refresh, 20000); return () => clearInterval(t); }, [refresh]);

  const run = async (key, fn, ok) => {
    if (!wallet.isConnected) return wallet.connect();
    if (wallet.wrongNetwork) return wallet.switchNetwork();
    setBusy({ key, status: 'Preparing…' }); setResult(null);
    try {
      const res = await fn(walletClientFor(wallet.provider, wallet.address), (status) => setBusy({ key, status }));
      setResult({ ok: true, text: ok, hash: res.hash }); await refresh(); return true;
    } catch (e) { setResult({ ok: false, text: txError(e) }); return false; } finally { setBusy(null); }
  };

  const now = Date.now() / 1000;
  const open = book.offers.filter((o) => o.state === 0 && !o.cancelled && o.available > 0 && o.symbol === symbol && o.isCall === isCall && !same(o.writer, wallet.address))
    .sort((a, b) => a.expiry - b.expiry || a.strike - b.strike);
  const mine = book.offers.filter((o) => same(o.writer, wallet.address));

  return (
    <div className="opt">
      <header className="opt-head panel">
        <div>
          <p className="eyebrow">ChainInkCashOptions · {NETWORK.name}</p>
          <h2 className="opt-title">Cash-settled weekly options</h2>
          <p className="dim">Expire Fridays 21:00 UTC. Settled automatically from the keeper’s oracle price, checked against the Uniswap pool. In-the-money holders are paid the difference; nobody has to exercise.</p>
        </div>
        <dl className="opt-facts">
          <div><dt>Contract</dt><dd>{deployed ? <a href={explorerAddressUrl(CONTRACTS.cashOptions)} target="_blank" rel="noreferrer">{shortAddress(CONTRACTS.cashOptions)}</a> : 'Not deployed yet'}</dd></div>
          <div><dt>Oracle</dt><dd>{CONTRACTS.oracle ? <a href={explorerAddressUrl(CONTRACTS.oracle)} target="_blank" rel="noreferrer">{shortAddress(CONTRACTS.oracle)}</a> : '--'}</dd></div>
          <div><dt>Fee</dt><dd>{book.feeBps != null ? `${book.feeBps / 100}% of premium → stakers + burn` : '--'}</dd></div>
        </dl>
      </header>

      {!deployed && <p className="empty">Cash-settled options are not deployed on {NETWORK.name} yet.</p>}

      <div className="opt-bar">
        <div className="seg" role="tablist" aria-label="Cash options views">
          {TABS.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'is-on' : ''} onClick={() => { setTab(k); setResult(null); }}>{l}</button>)}
        </div>
        {tab !== 'mine' && (
          <div className="opt-filters">
            <label className="field-inline"><span className="sr-only">Underlying</span>
              <select value={symbol} onChange={(e) => setSymbol(e.target.value)}>{EQUITIES.map((e) => <option key={e.symbol} value={e.symbol}>{e.ticker} · {e.name}</option>)}</select>
            </label>
            <div className="seg" role="group" aria-label="Option type">
              <button className={isCall ? 'is-on is-buy' : ''} onClick={() => setIsCall(true)} aria-pressed={isCall}>Calls</button>
              <button className={!isCall ? 'is-on is-sell' : ''} onClick={() => setIsCall(false)} aria-pressed={!isCall}>Puts</button>
            </div>
            <span className="opt-spot">Oracle <strong className="tabular">{oracle ? fmtUsd(oracle.price) : <span className="dim">waiting for the keeper</span>}</strong>{oracle && <span className="dim"> · {Math.max(0, Math.round((now - oracle.updatedAt) / 60))} min ago</span>}</span>
          </div>
        )}
      </div>

      {result && <p className={result.ok ? 'opt-result is-ok' : 'opt-result is-err'} role="status">{result.text}{result.hash && <> · <a href={explorerTxUrl(result.hash)} target="_blank" rel="noreferrer">View transaction ↗</a></>}</p>}
      {err && <p className="opt-result is-err">Could not read the contract: {err}</p>}

      {deployed && tab === 'buy' && <CashBuy offers={open} busy={busy} run={run} spot={oracle?.price} isCall={isCall} symbol={symbol} />}
      {deployed && tab === 'write' && <CashWrite symbol={symbol} isCall={isCall} spot={oracle?.price} busy={busy} run={run} paused={book.paused} feeBps={book.feeBps} />}
      {deployed && tab === 'mine' && <CashMine book={book} mine={mine} busy={busy} run={run} connected={wallet.isConnected} connect={wallet.connect} />}

      <section className="opt-explain panel">
        <h3>How cash settlement works</h3>
        <div className="opt-explain-grid">
          <div><h4>Call</h4><p>The writer locks the shares. At expiry, if the settlement price S is above the strike K, each option pays (S − K) / S shares, the in-the-money value paid in the stock. The writer keeps the rest and the premium.</p></div>
          <div><h4>Put</h4><p>The writer locks strike × size in USDG. If S is below K, each option pays K − S in USDG. The writer gets back the rest and the premium.</p></div>
          <div><h4>If the price never comes</h4><p>The keeper has 72 hours after expiry to record S, within 10% of the live pool price. If it doesn’t, the week is void: buyers get their premium back and writers get all their collateral back.</p></div>
        </div>
      </section>
    </div>
  );
}

function CashBuy({ offers, busy, run, spot, isCall, symbol }) {
  const [sizes, setSizes] = useState({});
  if (!offers.length) return <div className="empty">No open cash-settled {isCall ? 'calls' : 'puts'} on {symbol}. Write one and set the price yourself.</div>;
  return (
    <div className="opt-table" role="table" aria-label="Open offers">
      <div className="opt-row opt-row-head" role="row"><span>Strike</span><span>Expiry</span><span>Premium / share</span><span>Breakeven</span><span>Available</span><span>Buy</span></div>
      {offers.map((o) => {
        const size = sizes[o.id] ?? '';
        const key = `cb-${o.id}`;
        return (
          <div key={o.id} className="opt-row" role="row">
            <span className="tabular"><strong>{fmtUsd(o.strike)}</strong>{spot && <small className="dim">{(((o.strike / spot) - 1) * 100).toFixed(1)}% vs oracle</small>}</span>
            <span>{fmtDate(o.expiry)}</span>
            <span className="tabular">{fmtUsd(o.premium)}</span>
            <span className="tabular">{fmtUsd(o.isCall ? o.strike + o.premium : o.strike - o.premium)}</span>
            <span className="tabular">{fmtNum(o.available, 4)}</span>
            <span className="opt-buy">
              <input inputMode="decimal" placeholder="Shares" value={size} aria-label={`Shares to buy from offer ${o.id}`} onChange={(e) => setSizes({ ...sizes, [o.id]: e.target.value.replace(/[^0-9.]/g, '') })} />
              <button className="btn btn-gold" disabled={!(Number(size) > 0) || Number(size) > o.available || Boolean(busy)} onClick={() => run(key, (wc, s) => buyCash({ offer: o, size, walletClient: wc, onStatus: s }), `Bought ${size} ${o.symbol} ${o.isCall ? 'call' : 'put'} at ${fmtUsd(o.strike)}.`)}>
                {busy?.key === key ? busy.status : Number(size) > 0 ? `Pay ${fmtUsd(Number(size) * o.premium)}` : 'Buy'}
              </button>
            </span>
          </div>
        );
      })}
    </div>
  );
}

function CashWrite({ symbol, isCall, spot, busy, run, paused, feeBps }) {
  const stock = EQUITY_BY_SYMBOL[symbol];
  const expiries = useMemo(() => cashExpiries(6), []);
  const [expiry, setExpiry] = useState(expiries[0]);
  const [strike, setStrike] = useState('');
  const [size, setSize] = useState('');
  const [premium, setPremium] = useState('');
  useEffect(() => setStrike(''), [symbol, isCall]);
  const s = Number(strike), n = Number(size), p = Number(premium);
  const valid = s > 0 && n > 0 && premium !== '' && p >= 0;
  return (
    <div className="opt-write">
      <div className="panel opt-form">
        <div className="field">
          <span className="field-label">Strike (USDG per share){spot ? ` · oracle ${fmtUsd(spot)}` : ''}</span>
          <div className="field-amount"><input inputMode="decimal" placeholder="0.00" value={strike} onChange={(e) => setStrike(e.target.value.replace(/[^0-9.]/g, ''))} /><span>USDG</span></div>
          {spot && <div className="seg seg-sm opt-steps" role="group" aria-label="Strike presets">{[-10, -5, 0, 5, 10].map((pct) => <button key={pct} onClick={() => setStrike(String(roundStrike(spot * (1 + pct / 100))))}>{pct === 0 ? 'At price' : `${pct > 0 ? '+' : ''}${pct}%`}</button>)}</div>}
        </div>
        <label className="field"><span className="field-label">Expiry (Fridays 21:00 UTC, after the US close)</span>
          <select value={expiry} onChange={(e) => setExpiry(Number(e.target.value))}>{expiries.map((t) => <option key={t} value={t}>{fmtDate(t)}</option>)}</select>
        </label>
        <div className="opt-two">
          <label className="field"><span className="field-label">Size (shares)</span><div className="field-amount"><input inputMode="decimal" placeholder="0.0" value={size} onChange={(e) => setSize(e.target.value.replace(/[^0-9.]/g, ''))} /><span>{stock.ticker}</span></div></label>
          <label className="field"><span className="field-label">Premium per share</span><div className="field-amount"><input inputMode="decimal" placeholder="0.00" value={premium} onChange={(e) => setPremium(e.target.value.replace(/[^0-9.]/g, ''))} /><span>USDG</span></div></label>
        </div>
        <button className="btn btn-gold btn-block btn-lg" disabled={paused || !valid || Boolean(busy)} onClick={() => run('cw', (wc, st) => writeCash({ symbol, isCall, strike, premium, size, expiry, walletClient: wc, onStatus: st }), `Offer written: ${size} ${symbol} cash-settled ${isCall ? 'call' : 'put'} at ${fmtUsd(s)}.`)}>
          {busy?.key === 'cw' ? busy.status : paused ? 'New offers are paused' : `Write cash-settled ${isCall ? 'call' : 'put'}`}
        </button>
      </div>
      <div className="panel">
        <h3 className="opt-sub">What you are agreeing to</h3>
        <div className="quote">
          <div><span>You lock now</span><strong className="tabular">{valid ? (isCall ? `${fmtNum(n, 6)} ${stock.ticker}` : `${fmtUsd(n * s)} USDG`) : '--'}</strong></div>
          <div><span>You earn if fully sold</span><strong className="tabular txt-up">{valid ? fmtUsd(n * p * (1 - (feeBps || 0) / 10_000)) : '--'}</strong></div>
          <div><span>Paid at settlement</span><span>{valid ? (isCall ? `(S − ${fmtUsd(s)}) / S shares each, if S > strike` : `${fmtUsd(s)} − S USDG each, if S < strike`) : '--'}</span></div>
          <div><span>Premium</span><span>Held until expiry, then credited to you</span></div>
        </div>
        <p className="note">Unsold size can be cancelled any time. If the week is void (no settlement price within 72 hours), you get all your collateral back and the buyers get their premium back.</p>
      </div>
    </div>
  );
}

function CashMine({ book, mine, busy, run, connected, connect }) {
  if (!connected) return <div className="empty"><button className="btn btn-gold" onClick={() => connect()}>Connect wallet</button> to see your options.</div>;
  return (
    <div className="opt-mine">
      <section className="panel">
        <h3 className="opt-sub">Options you hold</h3>
        {!book.positions.length ? <p className="empty-sm">None yet.</p> : book.positions.map((o) => (
          <div key={o.id} className="opt-line">
            <span><strong>{o.symbol} {o.isCall ? 'call' : 'put'} {fmtUsd(o.strike)} · {fmtDate(o.expiry)}</strong><small className="dim">{fmtNum(o.long, 6)} shares · {o.stateLabel}{o.settlement ? ` at ${fmtUsd(o.settlement)}` : ''}</small></span>
            {o.state >= 2 && <button className="btn btn-gold" disabled={Boolean(busy)} onClick={() => run(`cc-${o.id}`, (wc, s) => claimCash({ offer: o, walletClient: wc, onStatus: s }), 'Claimed.')}>{busy?.key === `cc-${o.id}` ? busy.status : o.state === 3 ? 'Refund premium' : 'Claim payout'}</button>}
          </div>
        ))}
      </section>
      <section className="panel">
        <h3 className="opt-sub">Offers you wrote</h3>
        {!mine.length ? <p className="empty-sm">None yet.</p> : mine.map((o) => (
          <div key={o.id} className="opt-line">
            <span><strong>{o.symbol} {o.isCall ? 'call' : 'put'} {fmtUsd(o.strike)} · {fmtDate(o.expiry)}</strong><small className="dim">sold {fmtNum(o.sold, 4)} / {fmtNum(o.amount, 4)} · {o.writerSettled ? 'settled' : o.stateLabel}</small></span>
            {o.state >= 2 && !o.writerSettled && <button className="btn btn-gold" disabled={Boolean(busy)} onClick={() => run(`cs-${o.id}`, (wc, s) => settleCashWriter({ offer: o, walletClient: wc, onStatus: s }), 'Settled: collateral and premium credited.')}>{busy?.key === `cs-${o.id}` ? busy.status : 'Settle'}</button>}
            {o.state === 0 && !o.cancelled && <button className="btn btn-ghost" disabled={Boolean(busy)} onClick={() => run(`cx-${o.id}`, (wc, s) => cancelCash({ offer: o, walletClient: wc, onStatus: s }), 'Unsold size cancelled.')}>{busy?.key === `cx-${o.id}` ? busy.status : 'Cancel unsold'}</button>}
          </div>
        ))}
      </section>
      <section className="panel">
        <h3 className="opt-sub">Ready to withdraw</h3>
        {!book.credits.length ? <p className="empty-sm">Nothing to withdraw.</p> : book.credits.map((c) => (
          <div key={c.token.address} className="opt-line">
            <span><strong className="tabular">{fmtNum(c.amount, 6)} {c.token.ticker || c.token.symbol}</strong></span>
            <button className="btn btn-gold" disabled={Boolean(busy)} onClick={() => run(`cw-${c.token.symbol}`, (wc, s) => withdrawCash({ token: c.token, walletClient: wc, onStatus: s }), 'Withdrawn.')}>{busy?.key === `cw-${c.token.symbol}` ? busy.status : 'Withdraw'}</button>
          </div>
        ))}
      </section>
    </div>
  );
}
