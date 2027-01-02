import { useCallback, useEffect, useState } from 'react';
import { SectionHead } from '../components/SectionHead';
import { VAULTS } from '../config/contracts';
import { NETWORK, explorerAddressUrl, explorerTxUrl } from '../config/network';
import { useWallet } from '../hooks/useWallet';
import { txError, walletClientFor } from '../lib/chain';
import { loadOraclePrices } from '../services/cashOptions';
import {
  cancelVaultDeposit, claimFromVault, closeVaultRound, depositToVault, loadVaults, processVault, requestVaultWithdraw,
} from '../services/vaults';
import { fmtNum, fmtUsd, shortAddress } from '../utils/format';

const fmtDate = (ts) => new Date(ts * 1000).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export default function Vaults() {
  const wallet = useWallet();
  const [vaults, setVaults] = useState(null);
  const [prices, setPrices] = useState({});
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(null);
  const [result, setResult] = useState(null);
  const deployed = Object.keys(VAULTS || {}).length > 0;

  const refresh = useCallback(async () => {
    if (!deployed) return;
    try {
      const [v, p] = await Promise.all([loadVaults({ account: wallet.address }), loadOraclePrices()]);
      setVaults(v); setPrices(p); setErr(null);
    } catch (e) { setErr(txError(e)); }
  }, [deployed, wallet.address]);

  useEffect(() => { refresh(); const t = setInterval(refresh, 20000); return () => clearInterval(t); }, [refresh]);

  const run = async (key, fn, ok) => {
    if (!wallet.isConnected) return wallet.connect();
    if (wallet.wrongNetwork) return wallet.switchNetwork();
    setBusy({ key, status: 'Preparing…' }); setResult(null);
    try {
      const res = await fn(walletClientFor(wallet.provider, wallet.address), (status) => setBusy({ key, status }));
      setResult({ ok: true, text: ok, hash: res.hash });
      await refresh();
    } catch (e) { setResult({ ok: false, text: txError(e) }); } finally { setBusy(null); }
  };

  return (
    <>
      <section className="section section-first section-tight">
        <div className="wrap">
          <SectionHead title="Covered-call vaults" sub="Deposit a wrapped xStock (wSPYx, wTSLAx or wPLTRx). Each week the vault writes a cash-settled covered call above the market and pays the USDG premium to depositors. You keep the stock unless it rallies past the strike, in which case part of the gain above the strike goes to the option buyer." />
        </div>
      </section>
      <section className="section">
        <div className="wrap">
          {!deployed && <p className="empty">The vaults are not deployed on {NETWORK.name} yet.</p>}
          {err && <p className="opt-result is-err">Could not read the vaults: {err}</p>}
          {result && <p className={result.ok ? 'opt-result is-ok' : 'opt-result is-err'} role="status">{result.text}{result.hash && <> · <a href={explorerTxUrl(result.hash)} target="_blank" rel="noreferrer">View transaction ↗</a></>}</p>}
          {deployed && !vaults && !err && <div className="empty">Loading vaults…</div>}
          {vaults && <div className="vault-grid2">{vaults.map((v) => <VaultCard key={v.symbol} v={v} price={prices[v.symbol]?.price} busy={busy} run={run} connected={wallet.isConnected} />)}</div>}
          <section className="opt-explain panel">
            <h3>How a vault week works</h3>
            <div className="opt-explain-grid">
              <div><h4>Queue in, queue out</h4><p>Deposits and withdrawals wait for the end of the current round and are processed at a price that already includes that round’s result. Nobody can jump in just for a good week or out just before a bad one.</p></div>
              <div><h4>Bounded keeper</h4><p>Our keeper bot picks the strike and premium, but the contract only accepts strikes at least {vaults?.[0] ? vaults[0].minOtmBps / 100 : 5}% above the oracle price and a minimum premium. It cannot write in-the-money calls or give options away.</p></div>
              <div><h4>No keeper needed to leave</h4><p>Closing a finished round and processing the queues are open to anyone, from this page. If the keeper stopped, an unsettled round turns void after 72 hours and everyone gets their stock back.</p></div>
            </div>
          </section>
          <p className="disclaimer">Premiums are not guaranteed: if nobody buys the week’s call, there is no premium. If the stock rallies past the strike, the vault gives up part of that gain. A {vaults?.[0] ? vaults[0].perfFeeBps / 100 : 10}% performance fee on premium goes half to stakers, half to the token buyback.</p>
        </div>
      </section>
    </>
  );
}

function VaultCard({ v, price, busy, run, connected }) {
  const [amt, setAmt] = useState('');
  const [wd, setWd] = useState('');
  const k = (s) => `${v.symbol}-${s}`;
  const b = (s) => (busy?.key === k(s) ? busy.status : null);
  const lastYield = v.lastRoundPremium && v.lastRoundWritten && v.lastRoundStrike ? (v.lastRoundPremium / (v.totalAssets * (price || v.lastRoundStrike))) * 100 : null;
  const now = Date.now() / 1000;
  const canClose = v.roundActive && v.roundExpiry && now > v.roundExpiry;
  const queued = v.pendingDeposits > 0 || v.pendingWithdrawShares > 0;

  return (
    <article className="panel vcard">
      <header className="vcard-head">
        <div><h3>{v.token.ticker}</h3><p className="dim">{v.token.name} covered calls</p></div>
        <a className="dim" href={explorerAddressUrl(v.address)} target="_blank" rel="noreferrer">{shortAddress(v.address)}</a>
      </header>
      <div className="quote">
        <div><span>In the vault</span><strong className="tabular">{fmtNum(v.totalAssets, 4)} {v.symbol}</strong></div>
        <div><span>Oracle price</span><span className="tabular">{price ? fmtUsd(price) : <span className="dim">Waiting for the keeper</span>}</span></div>
        <div><span>This week</span><span>{v.round ? `${fmtNum(v.round.sold, 4)} / ${fmtNum(v.round.written, 4)} sold · strike ${fmtUsd(v.round.strike)} · ${fmtDate(v.round.expiry)}` : 'No round running'}</span></div>
        <div><span>Last round paid</span><span className="tabular">{v.lastRoundPremium ? `${fmtUsd(v.lastRoundPremium)}${lastYield ? ` (${lastYield.toFixed(2)}% of vault)` : ''}` : <span className="dim">No round finished yet</span>}</span></div>
        <div><span>Queued</span><span className="tabular">{fmtNum(v.pendingDeposits, 4)} in · {fmtNum(v.pendingWithdrawShares, 4)} shares out</span></div>
      </div>

      {v.me && (
        <div className="quote vcard-me">
          <div><span>Your shares</span><strong className="tabular">{fmtNum(v.me.shares, 6)} ≈ {fmtNum(v.me.stockValue, 6)} {v.symbol}</strong></div>
          <div><span>Premium to claim</span><strong className="tabular txt-up">{fmtUsd(v.me.rewards)}</strong></div>
          {v.me.deposit.amount > 0 && <div><span>Deposit</span><span>{fmtNum(v.me.deposit.amount, 6)} {v.symbol} · {v.me.deposit.processed ? 'ready to claim as shares' : 'queued for next round'}</span></div>}
          {v.me.withdraw.shares > 0 && <div><span>Withdrawal</span><span>{fmtNum(v.me.withdraw.shares, 6)} shares · {v.me.withdraw.processed ? 'ready to claim' : 'queued for next round'}</span></div>}
        </div>
      )}

      <div className="vcard-actions">
        <div className="opt-buy">
          <input inputMode="decimal" placeholder={`${v.symbol} to deposit`} value={amt} onChange={(e) => setAmt(e.target.value.replace(/[^0-9.]/g, ''))} aria-label={`Amount of ${v.symbol} to deposit`} />
          <button className="btn btn-gold" disabled={Boolean(busy) || !(Number(amt) > 0)} onClick={() => run(k('dep'), (wc, s) => depositToVault({ vault: v, amount: amt, walletClient: wc, onStatus: s }), `Deposit of ${amt} ${v.symbol} queued.`)}>{b('dep') || 'Deposit'}</button>
        </div>
        {connected && v.me?.wallet > 0 && <button className="link-btn" onClick={() => setAmt(String(v.me.wallet))}>Max: {fmtNum(v.me.wallet, 6)}</button>}
        {v.me?.shares > 0 && (
          <div className="opt-buy">
            <input inputMode="decimal" placeholder="Shares to withdraw" value={wd} onChange={(e) => setWd(e.target.value.replace(/[^0-9.]/g, ''))} aria-label="Shares to withdraw" />
            <button className="btn btn-ghost" disabled={Boolean(busy) || !(Number(wd) > 0) || Number(wd) > v.me.shares} onClick={() => run(k('wd'), (wc, s) => requestVaultWithdraw({ vault: v, shares: wd, walletClient: wc, onStatus: s }), 'Withdrawal queued for the end of the round.')}>{b('wd') || 'Request withdrawal'}</button>
          </div>
        )}
        <div className="vcard-row">
          {v.me && (v.me.rewards > 0 || v.me.deposit.processed || v.me.withdraw.processed) && (
            <button className="btn btn-gold" disabled={Boolean(busy)} onClick={() => run(k('claim'), (wc, s) => claimFromVault({ vault: v, walletClient: wc, onStatus: s }), 'Claimed.')}>{b('claim') || 'Claim'}</button>
          )}
          {v.me?.deposit.amount > 0 && !v.me.deposit.processed && (
            <button className="btn btn-quiet" disabled={Boolean(busy)} onClick={() => run(k('cancel'), (wc, s) => cancelVaultDeposit({ vault: v, walletClient: wc, onStatus: s }), 'Deposit cancelled and returned.')}>{b('cancel') || 'Cancel deposit'}</button>
          )}
          {canClose && <button className="btn btn-quiet" disabled={Boolean(busy)} onClick={() => run(k('close'), (wc, s) => closeVaultRound({ vault: v, walletClient: wc, onStatus: s }), 'Round closed.')}>{b('close') || 'Close finished round'}</button>}
          {!v.roundActive && queued && <button className="btn btn-quiet" disabled={Boolean(busy)} onClick={() => run(k('proc'), (wc, s) => processVault({ vault: v, walletClient: wc, onStatus: s }), 'Queues processed.')}>{b('proc') || 'Process queue now'}</button>}
        </div>
      </div>
    </article>
  );
}
