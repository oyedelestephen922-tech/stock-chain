import { useCallback, useEffect, useState } from 'react';
import { formatUnits, parseAbi, parseUnits } from 'viem';
import { SectionHead } from '../components/SectionHead';
import { CONTRACTS } from '../config/contracts';
import { NETWORK, explorerAddressUrl, explorerTxUrl } from '../config/network';
import { USDG } from '../config/ink';
import { useWallet } from '../hooks/useWallet';
import { publicClient, txError, walletClientFor } from '../lib/chain';
import { fmtNum, shortAddress } from '../utils/format';

const STAKING = parseAbi([
  'function stakeToken() view returns (address)',
  'function totalStaked() view returns (uint256)',
  'function rewardForDuration() view returns (uint256)',
  'function periodFinish() view returns (uint256)',
  'function totalRewarded() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function earned(address) view returns (uint256)',
  'function stake(uint256 amount)',
  'function withdraw(uint256 amount)',
  'function getReward()',
  'function exit()',
]);
const ERC20 = parseAbi([
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);

export default function Staking() {
  const wallet = useWallet();
  const address = CONTRACTS.staking;
  const [s, setS] = useState(null);
  const [err, setErr] = useState(null);
  const [amt, setAmt] = useState('');
  const [out, setOut] = useState('');
  const [busy, setBusy] = useState(null);
  const [result, setResult] = useState(null);

  const load = useCallback(async () => {
    if (!address) return;
    try {
      const rd = (functionName, args = []) => publicClient.readContract({ address, abi: STAKING, functionName, args });
      const [token, total, week, finish, allTime] = await Promise.all([rd('stakeToken'), rd('totalStaked'), rd('rewardForDuration'), rd('periodFinish'), rd('totalRewarded')]);
      const open = token !== '0x0000000000000000000000000000000000000000';
      let meta = { symbol: 'TOKEN', decimals: 18 };
      let me = null;
      if (open) {
        const [symbol, decimals] = await Promise.all([
          publicClient.readContract({ address: token, abi: ERC20, functionName: 'symbol' }),
          publicClient.readContract({ address: token, abi: ERC20, functionName: 'decimals' }),
        ]);
        meta = { symbol, decimals };
        if (wallet.address) {
          const [staked, earned, bal, allowance] = await Promise.all([
            rd('balanceOf', [wallet.address]), rd('earned', [wallet.address]),
            publicClient.readContract({ address: token, abi: ERC20, functionName: 'balanceOf', args: [wallet.address] }),
            publicClient.readContract({ address: token, abi: ERC20, functionName: 'allowance', args: [wallet.address, address] }),
          ]);
          me = { staked, earned, bal, allowance };
        }
      }
      setS({ token, open, total, week, finish: Number(finish), allTime, ...meta, me });
      setErr(null);
    } catch (e) { setErr(txError(e)); }
  }, [address, wallet.address]);

  useEffect(() => { load(); const t = setInterval(load, 20000); return () => clearInterval(t); }, [load]);

  const run = async (key, fn, ok) => {
    if (!wallet.isConnected) return wallet.connect();
    if (wallet.wrongNetwork) return wallet.switchNetwork();
    setBusy(key); setResult(null);
    try {
      const wc = walletClientFor(wallet.provider, wallet.address);
      const hash = await fn(wc);
      const rc = await publicClient.waitForTransactionReceipt({ hash });
      if (rc.status !== 'success') throw new Error('The transaction reverted.');
      setResult({ ok: true, text: ok, hash });
      await load();
    } catch (e) { setResult({ ok: false, text: txError(e) }); } finally { setBusy(null); }
  };

  const send = async (wc, functionName, args = []) => {
    await publicClient.simulateContract({ account: wallet.address, address, abi: STAKING, functionName, args });
    return wc.writeContract({ address, abi: STAKING, functionName, args });
  };

  const stake = () => run('stake', async (wc) => {
    const raw = parseUnits(amt, s.decimals);
    if (s.me.allowance < raw) {
      const h = await wc.writeContract({ address: s.token, abi: ERC20, functionName: 'approve', args: [address, raw] });
      const r = await publicClient.waitForTransactionReceipt({ hash: h });
      if (r.status !== 'success') throw new Error('The approval reverted.');
    }
    return send(wc, 'stake', [raw]);
  }, `Staked ${amt} ${s.symbol}.`);

  const fmtTok = (v) => fmtNum(Number(formatUnits(v, s?.decimals || 18)), 4);
  const fmtStable = (v) => fmtNum(Number(formatUnits(v, USDG.decimals)), 2);
  const streaming = s && s.finish > Date.now() / 1000;
  const share = s?.me && s.total > 0n ? Number((s.me.staked * 10000n) / s.total) / 100 : 0;

  return (
    <>
      <section className="section section-first section-tight">
        <div className="wrap">
          <SectionHead title="Staking" sub="Stake the ChainInk token and earn USDG from protocol fees. Half of every options and vault fee is streamed to stakers over 7 days, pro rata to stake. No lock-up: unstake and claim any time." />
        </div>
      </section>
      <section className="section">
        <div className="wrap">
          {!address && <p className="empty">Staking is not deployed on {NETWORK.name} yet.</p>}
          {err && <p className="opt-result is-err">Could not read staking: {err}</p>}
          {result && <p className={result.ok ? 'opt-result is-ok' : 'opt-result is-err'} role="status">{result.text}{result.hash && <> · <a href={explorerTxUrl(result.hash)} target="_blank" rel="noreferrer">View transaction ↗</a></>}</p>}
          {address && !s && !err && <div className="empty">Loading staking…</div>}
          {s && (
            <article className="panel vcard">
              <header className="vcard-head">
                <div><h3>Stake {s.open ? s.symbol : 'the ChainInk token'}</h3><p className="dim">Earn USDG</p></div>
                <a className="dim" href={explorerAddressUrl(address)} target="_blank" rel="noreferrer">{shortAddress(address)} ↗</a>
              </header>
              {!s.open && <p className="empty">Staking opens when the ChainInk token launches. Follow our X for the date.</p>}
              <div className="quote">
                <div><span>Total staked</span><strong className="tabular">{s.open ? `${fmtTok(s.total)} ${s.symbol}` : '–'}</strong></div>
                <div><span>Paid to stakers this week</span><span className="tabular">{streaming ? `${fmtStable(s.week)} USDG` : 'No stream running'}</span></div>
                <div><span>USDG sent to stakers, all time</span><span className="tabular">{fmtStable(s.allTime)} USDG</span></div>
              </div>
              {s.open && s.me && (
                <div className="quote vcard-me">
                  <div><span>Your stake</span><strong className="tabular">{fmtTok(s.me.staked)} {s.symbol}{share ? ` · ${share}% of the pool` : ''}</strong></div>
                  <div><span>USDG to claim</span><strong className="tabular txt-up">{fmtStable(s.me.earned)} USDG</strong></div>
                  <div><span>In your wallet</span><span className="tabular">{fmtTok(s.me.bal)} {s.symbol}</span></div>
                </div>
              )}
              {s.open && (
                <div className="vcard-actions">
                  <div className="opt-buy">
                    <input inputMode="decimal" placeholder={`${s.symbol} to stake`} value={amt} onChange={(e) => setAmt(e.target.value.replace(/[^0-9.]/g, ''))} aria-label="Amount to stake" />
                    <button className="btn btn-gold" disabled={Boolean(busy) || !(Number(amt) > 0)} onClick={stake}>{busy === 'stake' ? 'Staking…' : wallet.isConnected ? 'Stake' : 'Connect wallet'}</button>
                  </div>
                  {s.me?.bal > 0n && <button className="link-btn" onClick={() => setAmt(formatUnits(s.me.bal, s.decimals))}>Max: {fmtTok(s.me.bal)}</button>}
                  {s.me?.staked > 0n && (
                    <div className="opt-buy">
                      <input inputMode="decimal" placeholder={`${s.symbol} to unstake`} value={out} onChange={(e) => setOut(e.target.value.replace(/[^0-9.]/g, ''))} aria-label="Amount to unstake" />
                      <button className="btn btn-ghost" disabled={Boolean(busy) || !(Number(out) > 0)} onClick={() => run('out', (wc) => send(wc, 'withdraw', [parseUnits(out, s.decimals)]), `Unstaked ${out} ${s.symbol}.`)}>{busy === 'out' ? 'Unstaking…' : 'Unstake'}</button>
                    </div>
                  )}
                  <div className="vcard-row">
                    {s.me?.earned > 0n && <button className="btn btn-gold" disabled={Boolean(busy)} onClick={() => run('claim', (wc) => send(wc, 'getReward'), 'USDG claimed.')}>{busy === 'claim' ? 'Claiming…' : `Claim ${fmtStable(s.me.earned)} USDG`}</button>}
                    {s.me?.staked > 0n && <button className="btn btn-quiet" disabled={Boolean(busy)} onClick={() => run('exit', (wc) => send(wc, 'exit'), 'Unstaked everything and claimed.')}>{busy === 'exit' ? 'Working…' : 'Unstake all and claim'}</button>}
                  </div>
                </div>
              )}
            </article>
          )}
          <p className="disclaimer">Rewards are not guaranteed: they are a share of the fees ChainInk actually earns, which can be zero. See <a href="#/docs/staking">how staking works</a>.</p>
        </div>
      </section>
    </>
  );
}
