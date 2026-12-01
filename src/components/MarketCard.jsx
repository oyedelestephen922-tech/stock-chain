import { fmtPct, fmtUsd } from '../utils/format';
import { Sparkline } from './Sparkline';

export function MarketCard({ market, onchain }) {
  const up = market.change24h >= 0;
  const gap = onchain?.price && market.price ? (onchain.price / market.price - 1) * 100 : null;
  return (
    <article className="market-card">
      <header className="market-card-head">
        <div>
          <h3 className="market-sym">{market.symbol}</h3>
          <p className="market-name">{market.name}</p>
        </div>
        <span className="market-status" title="Trading window">{market.status}</span>
      </header>
      <div className="market-card-price">
        <span className="price tabular">{fmtUsd(market.price)}</span>
        <span className={`chg tabular ${up ? 'txt-up' : 'txt-down'}`}>{fmtPct(market.change24h)}</span>
      </div>
      <p className="market-onchain" title="Mid price of the EQX/USDC Uniswap v4 pool on Elysium">
        <span>On-chain</span>
        <span className="tabular">{onchain?.price ? fmtUsd(onchain.price) : '--'}</span>
        {gap != null && <span className={`tabular ${Math.abs(gap) > 2 ? 'txt-down' : 'dim'}`}>{gap >= 0 ? '+' : ''}{gap.toFixed(2)}% vs exchange</span>}
      </p>
      <Sparkline data={market.spark} up={up} width={260} height={48} />
      <a className="btn btn-line btn-block" href={`#/trade/${market.symbol}`}>Trade {market.symbol}</a>
    </article>
  );
}
