import { useState } from 'react';
import { CashOptionsSection } from '../components/CashOptionsSection';
import { OptionsSection } from '../components/OptionsSection';
import { SectionHead } from '../components/SectionHead';

const MARKETS = [
  ['cash', 'Cash-settled · weekly', 'Settled automatically at Friday’s close from the oracle price. Nothing to do at expiry.'],
  ['physical', 'Physical · exercise anytime', 'No oracle at all. Holders swap shares for USDG at the strike whenever they choose, up to expiry.'],
];

export default function Options() {
  const [market, setMarket] = useState('cash');
  return (
    <>
      <section className="section section-first section-tight">
        <div className="wrap">
          <SectionHead
            title="Options"
            sub="Earn premium on wrapped xStocks or USDG you hold by writing covered calls and cash-secured puts, or buy them for defined-risk exposure. Every option is fully collateralised."
          />
          <div className="market-pick" role="tablist" aria-label="Option market">
            {MARKETS.map(([k, l, d]) => (
              <button key={k} role="tab" aria-selected={market === k} className={`market-pick-btn${market === k ? ' is-on' : ''}`} onClick={() => setMarket(k)}>
                <strong>{l}</strong><span>{d}</span>
              </button>
            ))}
          </div>
        </div>
      </section>
      <section className="section">
        <div className="wrap">{market === 'cash' ? <CashOptionsSection /> : <OptionsSection />}</div>
      </section>
    </>
  );
}
