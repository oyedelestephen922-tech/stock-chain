import { useAsync } from '../hooks/useAsync';
import { explorerAddressUrl } from '../config/network';
import { loadBuyback } from '../services/vaults';
import { fmtNum, fmtUsd, shortAddress } from '../utils/format';
import { SectionHead } from './SectionHead';
import { ChainCA } from './ChainCA';

/** Live $CHAIN buyback-and-burn totals, read from the ChainBuyback contract. */
export function BuybackPanel() {
  const { data, error } = useAsync(() => loadBuyback(), [], { intervalMs: 30000 });
  if (!data && !error) return null;
  return (
    <section className="section" aria-labelledby="burn-title">
      <div className="wrap">
        <SectionHead id="burn-title" title="Fees buy $CHAIN. Then it burns." sub="Every options fee and vault performance fee is paid in USDC to the buyback contract. Our keeper uses it to buy $CHAIN on Uniswap and burn it. The contract checks every buy against the pool’s own quote." />
        {error ? <p className="empty">Buyback data unavailable right now.</p> : (
          <div className="burn-grid">
            <div className="stat"><span className="stat-value tabular">{data.chain ? fmtNum(data.burned, 0) : 'Soon'}</span><span className="stat-label">$CHAIN burned</span></div>
            <div className="stat"><span className="stat-value tabular">{fmtUsd(data.spent)}</span><span className="stat-label">USDC spent on buybacks</span></div>
            <div className="stat"><span className="stat-value tabular">{fmtUsd(data.waiting)}</span><span className="stat-label">Fees waiting for the next buy</span></div>
            <div className="stat"><span className="stat-value tabular">{data.buys}</span><span className="stat-label">Buybacks so far</span></div>
          </div>
        )}
        <ChainCA variant="panel" />
        {data && <p className="note burn-note">{data.chain ? <>Burning <a href={explorerAddressUrl(data.chain)} target="_blank" rel="noreferrer">$CHAIN {shortAddress(data.chain)}</a>.</> : '$CHAIN is live. Fees accumulate here until buybacks are switched on for its pool.'} Contract: <a href={explorerAddressUrl(data.address)} target="_blank" rel="noreferrer">{shortAddress(data.address)}</a></p>}
      </div>
    </section>
  );
}
