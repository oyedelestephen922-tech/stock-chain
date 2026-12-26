import { useCallback, useEffect, useMemo, useState } from 'react';
import { CONTRACTS } from '../config/contracts';
import { EQUITIES, EQUITY_BY_SYMBOL, USDG } from '../config/ink';
import { NETWORK, explorerAddressUrl, explorerTxUrl } from '../config/network';
import { useMarkets, useOnchainPrices } from '../hooks/useData';
import { useWallet } from '../hooks/useWallet';
import { txError, walletClientFor } from '../lib/chain';
import {
  buyOffer, cancelOffer, collateralFor, exerciseOffer, expiryChoices, loadBook, reclaimOffer, withdrawCredit, writeOffer,
} from '../services/options';
import { fmtNum, fmtUsd, shortAddress } from '../utils/format';

const TABS = [['buy', 'Buy options'], ['write', 'Write options'], ['mine', 'My positions']];
const STRIKE_STEPS = [-10, -5, 0, 5, 10];
const fmtDate = (ts) => new Date(ts * 1000).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
const roundStrike = (p) => (p >= 200 ? Math.round(p / 5) * 5 : p >= 50 ? Math.round(p) : Math.round(p * 10) / 10);
const same = (a, b) => a && b && a.toLowerCase() === b.toLowerCase();

export function OptionsSection() {
  const wallet = useWallet();
  const pools = useOnchainPrices();
  const markets = useMarkets();
  const [tab, setTab] = useState('buy');
  const [symbol, setSymbol] = useState('NVDA');
  const [isCall, setIsCall] = useState(true);
  const [book, setBook] = useState({ offers: [], positions: [], credits: [], feeBps: null, paused: null });
  const [bookErr, setBookErr] = useState(null);
  const [loading, setLoading] = useState(Boolean(CONTRACTS.options));
  const [busy, setBusy] = useState(null); // { key, status }
  const [result, setResult] = useState(null); // { ok, text, hash }

  const deployed = Boolean(CONTRACTS.options);
  const poolPrice = pools.data?.[symbol]?.price;
  const exchangePrice = markets.data?.markets?.find((m) => m.symbol === symbol)?.price;
  const spot = poolPrice || exchangePrice;

  const refresh = useCallback(async () => {
    if (!deployed) return;
    try {
      setBook(await loadBook({ account: wallet.address }));
      setBookErr(null);
    } catch (e) {
      setBookErr(txError(e));
    } finally {
      setLoading(false);
    }
  }, [deployed, wallet.address]);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 20000);
    return () => clearInterval(t);
  }, [refresh]);

  /** Run a wallet action with status text, then refresh the book. */
  const run = async (key, fn, okText) => {
    if (!wallet.isConnected) return wallet.connect();
    if (wallet.wrongNetwork) return wallet.switchNetwork();
    setBusy({ key, status: 'Preparing…' });
    setResult(null);
    try {
      const walletClient = walletClientFor(wallet.provider, wallet.address);
      const res = await fn(walletClient, (status) => setBusy({ key, status }));
      setResult({ ok: true, text: okText, hash: res.hash });
      await refresh();
      return true;
    } catch (e) {
      setResult({ ok: false, text: txError(e) });
      return false;
    } finally {
      setBusy(null);
    }
  };

  const now = Math.floor(Date.now() / 1000);
  const open = book.offers.filter((o) => !o.cancelled && o.expiry > now && o.available > 0 && o.symbol === symbol && o.isCall === isCall && !same(o.writer, wallet.address))
    .sort((a, b) => a.expiry - b.expiry || a.strike - b.strike);
  const mine = book.offers.filter((o) => same(o.writer, wallet.address));

  return (
    <div className="opt">
      <header className="opt-head panel">
        <div>
          <p className="eyebrow">ChainInkOptions · {NETWORK.name}</p>
          <h2 className="opt-title">Covered calls and cash-secured puts</h2>
          <p className="dim">Fully collateralised. Settled by delivery at the strike, no price oracle. Exercise any time up to expiry.</p>
        </div>
        <dl className="opt-facts">
          <div><dt>Contract</dt><dd>{deployed ? <a href={explorerAddressUrl(CONTRACTS.options)} target="_blank" rel="noreferrer">{shortAddress(CONTRACTS.options)}</a> : 'Not deployed yet'}</dd></div>
          <div><dt>Fee</dt><dd>{book.feeBps != null ? `${book.feeBps / 100}% of premium` : '--'}</dd></div>
          <div><dt>Status</dt><dd>{!deployed ? '--' : book.paused ? 'New offers paused' : 'Open'}</dd></div>
        </dl>
      </header>

      {!deployed && (
        <p className="empty">The options contract has not been deployed to {NETWORK.name} yet. Everything below is the live interface; it switches on the moment the contract address is published.</p>
      )}

      <div className="opt-bar">
        <div className="seg" role="tablist" aria-label="Options views">
          {TABS.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'is-on' : ''} onClick={() => { setTab(k); setResult(null); }}>{l}</button>)}
        </div>
        {tab !== 'mine' && (
          <div className="opt-filters">
            <label className="field-inline">
              <span className="sr-only">Underlying</span>
              <select value={symbol} onChange={(e) => setSymbol(e.target.value)}>
                {EQUITIES.map((e) => <option key={e.symbol} value={e.symbol}>{e.ticker} · {e.name}</option>)}
              </select>
            </label>
            <div className="seg" role="group" aria-label="Option type">
              <button className={isCall ? 'is-on is-buy' : ''} onClick={() => setIsCall(true)} aria-pressed={isCall}>Calls</button>
              <button className={!isCall ? 'is-on is-sell' : ''} onClick={() => setIsCall(false)} aria-pressed={!isCall}>Puts</button>
            </div>
            <span className="opt-spot">
              Pool <strong className="tabular">{poolPrice ? fmtUsd(poolPrice) : '--'}</strong>
              <span className="dim"> · exchange {exchangePrice ? fmtUsd(exchangePrice) : '--'}</span>
            </span>
          </div>
        )}
      </div>

      {result && (
        <p className={result.ok ? 'opt-result is-ok' : 'opt-result is-err'} role="status">
          {result.text}{result.hash && <> · <a href={explorerTxUrl(result.hash)} target="_blank" rel="noreferrer">View transaction ↗</a></>}
        </p>
      )}
      {bookErr && <p className="opt-result is-err">Could not read the options contract: {bookErr}</p>}

      {tab === 'buy' && <BuyTab offers={open} loading={loading} spot={spot} busy={busy} run={run} isCall={isCall} symbol={symbol} deployed={deployed} />}
      {tab === 'write' && <WriteTab symbol={symbol} isCall={isCall} spot={spot} busy={busy} run={run} deployed={deployed} paused={book.paused} feeBps={book.feeBps} />}
      {tab === 'mine' && <MineTab book={book} mine={mine} busy={busy} run={run} connected={wallet.isConnected} connect={wallet.connect} />}

      <section className="opt-explain panel">
        <h3>How settlement works</h3>
        <div className="opt-explain-grid">
          <div><h4>Covered call</h4><p>The writer locks the shares. Until expiry, the holder can pay the strike in USDG and take the shares. If they never do, the writer reclaims the shares after expiry. The writer keeps the premium either way.</p></div>
          <div><h4>Cash-secured put</h4><p>The writer locks strike × size in USDG. Until expiry, the holder can hand over the shares and take the USDG. If they never do, the writer reclaims the USDG after expiry.</p></div>
          <div><h4>No oracle, no liquidations</h4><p>No price feed decides anything. The holder chooses whether exercising is worth it, at whatever the stock trades. Every payout is already locked in the contract.</p></div>
        </div>
      </section>
    </div>
  );
}

function BuyTab({ offers, loading, spot, busy, run, isCall, symbol, deployed }) {
  const [sizes, setSizes] = useState({});
  if (!deployed) return null;
  if (loading) return <div className="empty">Loading offers…</div>;
  if (!offers.length) return <div className="empty">No open {isCall ? 'call' : 'put'} offers on {symbol} right now. Write one and set the price yourself.</div>;
  return (
    <div className="opt-table" role="table" aria-label="Open offers">
      <div className="opt-row opt-row-head" role="row">
        <span role="columnheader">Strike</span><span role="columnheader">Expiry</span><span role="columnheader">Premium / share</span>
        <span role="columnheader">Breakeven</span><span role="columnheader">Available</span><span role="columnheader">Buy</span>
      </div>
      {offers.map((o) => {
        const size = sizes[o.id] ?? '';
        const breakeven = o.isCall ? o.strike + o.premium : o.strike - o.premium;
        const moneyness = spot ? (o.isCall ? spot - o.strike : o.strike - spot) : null;
        const key = `buy-${o.id}`;
        return (
          <div key={o.id} className="opt-row" role="row">
            <span role="cell" className="tabular"><strong>{fmtUsd(o.strike)}</strong>{moneyness != null && <small className={moneyness > 0 ? 'txt-up' : 'dim'}>{moneyness > 0 ? 'in the money' : 'out of the money'}</small>}</span>
            <span role="cell">{fmtDate(o.expiry)}</span>
            <span role="cell" className="tabular">{fmtUsd(o.premium)}</span>
            <span role="cell" className="tabular">{fmtUsd(breakeven)}</span>
            <span role="cell" className="tabular">{fmtNum(o.available, 4)}</span>
            <span role="cell" className="opt-buy">
              <input inputMode="decimal" placeholder="Shares" value={size} aria-label={`Shares to buy from offer ${o.id}`}
                onChange={(e) => setSizes({ ...sizes, [o.id]: e.target.value.replace(/[^0-9.]/g, '') })} />
              <button className="btn btn-gold" disabled={!(Number(size) > 0) || Number(size) > o.available || Boolean(busy)}
                onClick={() => run(key, (wc, onStatus) => buyOffer({ offer: o, size, walletClient: wc, onStatus }), `Bought ${size} ${o.symbol} ${o.isCall ? 'call' : 'put'} at ${fmtUsd(o.strike)}.`)}>
                {busy?.key === key ? busy.status : Number(size) > 0 ? `Pay ${fmtUsd(Number(size) * o.premium)}` : 'Buy'}
              </button>
            </span>
          </div>
        );
      })}
    </div>
  );
}

function WriteTab({ symbol, isCall, spot, busy, run, deployed, paused, feeBps }) {
  const stock = EQUITY_BY_SYMBOL[symbol];
  const expiries = useMemo(() => expiryChoices(6), []);
  const [expiry, setExpiry] = useState(expiries[0]);
  const [strike, setStrike] = useState('');
  const [size, setSize] = useState('');
  const [premium, setPremium] = useState('');
  useEffect(() => { setStrike(''); }, [symbol, isCall]);

  const s = Number(strike), n = Number(size), p = Number(premium);
  const valid = s > 0 && n > 0 && p >= 0 && premium !== '';
  let collateral = null;
  try { if (s > 0 && n > 0) collateral = collateralFor({ symbol, isCall, strike, size }); } catch { collateral = null; }
  const income = n * p * (1 - (feeBps || 0) / 10_000);
  const key = 'write';

  return (
    <div className="opt-write">
      <div className="panel opt-form">
        <div className="field">
          <span className="field-label">Strike (USDG per share){spot ? ` · pool ${fmtUsd(spot)}` : ''}</span>
          <div className="field-amount"><input inputMode="decimal" placeholder="0.00" value={strike} onChange={(e) => setStrike(e.target.value.replace(/[^0-9.]/g, ''))} /><span>USDG</span></div>
          {spot && (
            <div className="seg seg-sm opt-steps" role="group" aria-label="Strike presets">
              {STRIKE_STEPS.map((pct) => (
                <button key={pct} onClick={() => setStrike(String(roundStrike(spot * (1 + pct / 100))))}>{pct === 0 ? 'At pool' : `${pct > 0 ? '+' : ''}${pct}%`}</button>
              ))}
            </div>
          )}
        </div>
        <label className="field">
          <span className="field-label">Expiry (Fridays, 20:00 UTC)</span>
          <select value={expiry} onChange={(e) => setExpiry(Number(e.target.value))}>
            {expiries.map((t) => <option key={t} value={t}>{fmtDate(t)}</option>)}
          </select>
        </label>
        <div className="opt-two">
          <label className="field">
            <span className="field-label">Size (shares)</span>
            <div className="field-amount"><input inputMode="decimal" placeholder="0.0" value={size} onChange={(e) => setSize(e.target.value.replace(/[^0-9.]/g, ''))} /><span>{stock.ticker}</span></div>
          </label>
          <label className="field">
            <span className="field-label">Premium per share</span>
            <div className="field-amount"><input inputMode="decimal" placeholder="0.00" value={premium} onChange={(e) => setPremium(e.target.value.replace(/[^0-9.]/g, ''))} /><span>USDG</span></div>
          </label>
        </div>
        <button className="btn btn-gold btn-block btn-lg" disabled={!deployed || paused || !valid || Boolean(busy)}
          onClick={async () => {
            const ok = await run(key, (wc, onStatus) => writeOffer({ symbol, isCall, strike, premium, size, expiry, walletClient: wc, onStatus }), `Offer written: ${size} ${symbol} ${isCall ? 'call' : 'put'} at ${fmtUsd(s)}.`);
            if (ok) { setSize(''); setPremium(''); }
          }}>
          {busy?.key === key ? busy.status : !deployed ? 'Contract not deployed yet' : paused ? 'New offers are paused' : `Write ${isCall ? 'covered call' : 'cash-secured put'}`}
        </button>
      </div>

      <div className="panel">
        <h3 className="opt-sub">What you are agreeing to</h3>
        <div className="quote">
          <div><span>You lock now</span><strong className="tabular">{collateral ? `${fmtNum(Number(collateral.raw) / 10 ** collateral.token.decimals, 6)} ${collateral.token.symbol === USDG.symbol ? 'USDG' : stock.ticker}` : '--'}</strong></div>
          <div><span>You earn if fully sold</span><strong className="tabular txt-up">{valid ? fmtUsd(income) : '--'}</strong></div>
          <div><span>Protocol fee</span><span className="tabular">{feeBps != null ? `${feeBps / 100}% of premium` : '--'}</span></div>
          <div><span>If exercised you</span><span>{isCall ? `sell ${size || '…'} ${symbol} at ${s ? fmtUsd(s) : '…'}` : `buy ${size || '…'} ${symbol} at ${s ? fmtUsd(s) : '…'}`}</span></div>
          <div><span>If not exercised</span><span>Reclaim everything after expiry</span></div>
        </div>
        <p className="note">Unsold size can be cancelled any time. Sold contracts stay live until expiry: {isCall ? 'your shares stay locked and you give up gains above the strike' : 'your USDG stays locked and you may have to buy below the market'}.</p>
      </div>
    </div>
  );
}

function MineTab({ book, mine, busy, run, connected, connect }) {
  const [sizes, setSizes] = useState({});
  if (!connected) return <div className="empty"><button className="btn btn-gold" onClick={() => connect()}>Connect wallet</button> to see your options.</div>;
  const now = Math.floor(Date.now() / 1000);
  return (
    <div className="opt-mine">
      <section className="panel">
        <h3 className="opt-sub">Options you hold</h3>
        {!book.positions.length ? <p className="empty-sm">None yet.</p> : book.positions.map((o) => {
          const live = o.expiry >= now;
          const size = sizes[o.id] ?? String(o.long);
          const key = `ex-${o.id}`;
          return (
            <div key={o.id} className="opt-line">
              <span><strong>{o.symbol} {o.isCall ? 'call' : 'put'} {fmtUsd(o.strike)}</strong><small className="dim">{fmtNum(o.long, 6)} shares · {live ? `exercise until ${fmtDate(o.expiry)}` : 'expired'}</small></span>
              {live && (
                <span className="opt-buy">
                  <input inputMode="decimal" value={size} aria-label="Shares to exercise" onChange={(e) => setSizes({ ...sizes, [o.id]: e.target.value.replace(/[^0-9.]/g, '') })} />
                  <button className="btn btn-gold" disabled={!(Number(size) > 0) || Number(size) > o.long || Boolean(busy)}
                    onClick={() => run(key, (wc, onStatus) => exerciseOffer({ offer: o, size, walletClient: wc, onStatus }), `Exercised ${size} ${o.symbol} ${o.isCall ? 'call' : 'put'}.`)}>
                    {busy?.key === key ? busy.status : o.isCall ? `Pay ${fmtUsd(Number(size) * o.strike)}, get shares` : `Deliver shares, get ${fmtUsd(Number(size) * o.strike)}`}
                  </button>
                </span>
              )}
            </div>
          );
        })}
      </section>

      <section className="panel">
        <h3 className="opt-sub">Offers you wrote</h3>
        {!mine.length ? <p className="empty-sm">None yet.</p> : mine.map((o) => {
          const expired = o.expiry < now;
          const key = `w-${o.id}`;
          return (
            <div key={o.id} className="opt-line">
              <span><strong>{o.symbol} {o.isCall ? 'call' : 'put'} {fmtUsd(o.strike)} · {fmtDate(o.expiry)}</strong>
                <small className="dim">sold {fmtNum(o.sold, 4)} / {fmtNum(o.amount, 4)} · exercised {fmtNum(o.exercised, 4)} · locked {fmtNum(o.collateral, 6)} {o.isCall ? o.symbol : 'USDG'}{o.cancelled && !o.reclaimed ? ' · sales closed' : ''}{o.reclaimed ? ' · settled' : ''}</small></span>
              {expired && !o.reclaimed && (
                <button className="btn btn-gold" disabled={Boolean(busy)} onClick={() => run(key, (wc, onStatus) => reclaimOffer({ offer: o, walletClient: wc, onStatus }), 'Collateral reclaimed.')}>{busy?.key === key ? busy.status : 'Reclaim collateral'}</button>
              )}
              {!expired && !o.cancelled && (
                <button className="btn btn-ghost" disabled={Boolean(busy)} onClick={() => run(key, (wc, onStatus) => cancelOffer({ offer: o, walletClient: wc, onStatus }), 'Unsold size cancelled and its collateral returned.')}>{busy?.key === key ? busy.status : 'Cancel unsold'}</button>
              )}
            </div>
          );
        })}
      </section>

      <section className="panel">
        <h3 className="opt-sub">Ready to withdraw</h3>
        <p className="note">Premiums, strike payments and delivered shares are credited here, then you withdraw them.</p>
        {!book.credits.length ? <p className="empty-sm">Nothing to withdraw.</p> : book.credits.map((c) => {
          const key = `wd-${c.token.symbol}`;
          return (
            <div key={c.token.address} className="opt-line">
              <span><strong className="tabular">{fmtNum(c.amount, 6)} {c.token.ticker || c.token.symbol}</strong></span>
              <button className="btn btn-gold" disabled={Boolean(busy)} onClick={() => run(key, (wc, onStatus) => withdrawCredit({ token: c.token, walletClient: wc, onStatus }), `Withdrew ${fmtNum(c.amount, 6)} ${c.token.symbol}.`)}>{busy?.key === key ? busy.status : 'Withdraw'}</button>
            </div>
          );
        })}
      </section>
    </div>
  );
}
