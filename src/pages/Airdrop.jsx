import { useCallback, useEffect, useState } from 'react';
import { formatUnits, parseAbi } from 'viem';
import { SectionHead } from '../components/SectionHead';
import { CONTRACTS } from '../config/contracts';
import { CHAIN_TOKEN } from '../config/ink';
import { NETWORK, explorerAddressUrl, explorerTxUrl } from '../config/network';
import { useWallet } from '../hooks/useWallet';
import { publicClient, txError, walletClientFor } from '../lib/chain';
import { fmtNum, shortAddress } from '../utils/format';

// Round lists are published as static files by `npm run airdrop:start` (public/airdrop/).
const ABI = parseAbi([
  'function roundCount() view returns (uint256)',
  'function hasClaimed(uint256 round, address account) view returns (bool)',
  'function claim(uint256 id, address account, uint256 amount, bytes32[] proof)',
]);
const ROUNDS_ABI = [{ type: 'function', name: 'rounds', stateMutability: 'view', inputs: [{ type: 'uint256' }],
  outputs: [{ type: 'tuple', components: [{ name: 'root', type: 'bytes32' }, { name: 'total', type: 'uint128' }, { name: 'claimed', type: 'uint128' }, { name: 'deadline', type: 'uint64' }, { name: 'reclaimed', type: 'bool' }] }] }];

const sym = CHAIN_TOKEN.symbol ? `$${CHAIN_TOKEN.symbol}` : 'tokens';
const fmtDate = (ts) => new Date(ts * 1000).toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

export default function Airdrop() {
  const wallet = useWallet();
  const address = CONTRACTS.airdrop;
  const [rounds, setRounds] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(null);
  const [result, setResult] = useState(null);

  const load = useCallback(async () => {
    if (!address) return;
    try {
      const count = Number(await publicClient.readContract({ address, abi: ABI, functionName: 'roundCount' }));
      const out = [];
      for (let id = count - 1; id >= 0; id--) {
        const [r, list] = await Promise.all([
          publicClient.readContract({ address, abi: ROUNDS_ABI, functionName: 'rounds', args: [BigInt(id)] }),
          fetch(`/airdrop/round-${id}.json`, { cache: 'no-cache' }).then((x) => (x.ok ? x.json() : null)).catch(() => null),
        ]);
        const entry = wallet.address && list ? list.claims?.[wallet.address.toLowerCase()] : null;
        const claimed = entry ? await publicClient.readContract({ address, abi: ABI, functionName: 'hasClaimed', args: [BigInt(id), wallet.address] }) : false;
        const listOk = list && list.root?.toLowerCase() === r.root.toLowerCase();
        out.push({ id, ...r, entry: listOk ? entry : null, listOk, claimedByMe: claimed, recipients: list?.count });
      }
      setRounds(out); setErr(null);
    } catch (e) { setErr(txError(e)); }
  }, [address, wallet.address]);

  useEffect(() => { load(); }, [load]);

  const claim = async (r) => {
    if (!wallet.isConnected) return wallet.connect();
    if (wallet.wrongNetwork) return wallet.switchNetwork();
    setBusy(r.id); setResult(null);
    try {
      const wc = walletClientFor(wallet.provider, wallet.address);
      const args = [BigInt(r.id), wallet.address, BigInt(r.entry.amount), r.entry.proof];
      await publicClient.simulateContract({ account: wallet.address, address, abi: ABI, functionName: 'claim', args });
      const hash = await wc.writeContract({ address, abi: ABI, functionName: 'claim', args });
      const rc = await publicClient.waitForTransactionReceipt({ hash });
      if (rc.status !== 'success') throw new Error('The claim reverted.');
      setResult({ ok: true, text: `Claimed ${fmtNum(Number(formatUnits(BigInt(r.entry.amount), 18)), 4)} ${sym}.`, hash });
      await load();
    } catch (e) { setResult({ ok: false, text: txError(e) }); } finally { setBusy(null); }
  };

  const now = Date.now() / 1000;
  return (
    <>
      <section className="section section-first section-tight">
        <div className="wrap">
          <SectionHead title="Airdrop" sub={`Connect your wallet to see whether it is on an airdrop list, then claim. Each list is fixed when its round starts and can never be changed. Unclaimed tokens return to the team after the deadline. You only pay ${NETWORK.nativeCurrency.symbol} gas on ${NETWORK.name}.`} />
        </div>
      </section>
      <section className="section">
        <div className="wrap">
          {!address && <p className="empty">The airdrop contract is not deployed yet.</p>}
          {address && <p className="dim">Airdrop contract <a href={explorerAddressUrl(address)} target="_blank" rel="noreferrer">{shortAddress(address)} ↗</a></p>}
          {err && <p className="opt-result is-err">Could not read the airdrop: {err}</p>}
          {result && <p className={result.ok ? 'opt-result is-ok' : 'opt-result is-err'} role="status">{result.text}{result.hash && <> · <a href={explorerTxUrl(result.hash)} target="_blank" rel="noreferrer">View transaction ↗</a></>}</p>}
          {address && !rounds && !err && <div className="empty">Loading airdrop rounds…</div>}
          {rounds && rounds.length === 0 && <p className="empty">No airdrop round has started yet. Follow our X for the announcement.</p>}
          {rounds?.map((r) => {
            const open = now <= Number(r.deadline) && !r.reclaimed;
            const amount = r.entry ? Number(formatUnits(BigInt(r.entry.amount), 18)) : 0;
            return (
              <article key={r.id} className="panel vcard">
                <header className="vcard-head">
                  <div><h3>Round {r.id + 1}</h3><p className="dim">{open ? `Claim until ${fmtDate(Number(r.deadline))}` : 'Closed'}</p></div>
                </header>
                <div className="quote">
                  <div><span>Total</span><strong className="tabular">{fmtNum(Number(formatUnits(r.total, 18)), 0)} {sym}</strong></div>
                  <div><span>Claimed so far</span><span className="tabular">{fmtNum(Number(formatUnits(r.claimed, 18)), 0)} {sym}{r.recipients ? ` · ${r.recipients} wallets on the list` : ''}</span></div>
                  <div><span>Your wallet</span><span>{!wallet.isConnected ? 'Connect to check' : !r.listOk ? 'List not published yet' : r.entry ? `${fmtNum(amount, 4)} ${sym}${r.claimedByMe ? ' · claimed' : ''}` : 'Not on this list'}</span></div>
                </div>
                <div className="vcard-actions">
                  {!wallet.isConnected && <button className="btn btn-gold" onClick={wallet.connect}>Connect wallet</button>}
                  {wallet.isConnected && r.entry && !r.claimedByMe && open && (
                    <button className="btn btn-gold" disabled={busy !== null} onClick={() => claim(r)}>{busy === r.id ? 'Claiming…' : `Claim ${fmtNum(amount, 4)} ${sym}`}</button>
                  )}
                </div>
              </article>
            );
          })}
          <p className="disclaimer">Beware of fake airdrop sites. The only claim page is this one, and claiming never asks you to approve tokens or send anything except gas.</p>
        </div>
      </section>
    </>
  );
}
