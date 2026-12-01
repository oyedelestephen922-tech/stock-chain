import { Hero } from '../components/Hero';
import { HowItWorks } from '../components/HowItWorks';
import { MarketGrid } from '../components/MarketGrid';
import { MarketTicker } from '../components/MarketTicker';
import { SectionHead } from '../components/SectionHead';
import { SecuritySection } from '../components/SecuritySection';
import { StatsSection } from '../components/StatsSection';
import { Transparency } from '../components/Transparency';
import { BuybackPanel } from '../components/BuybackPanel';

const PRODUCTS = [
  { n: '01', name: 'Spot', body: 'Buy and sell eight EQX stocks against USDC. Quotes come from the live Uniswap v4 pool, and the trade settles there in one transaction.', to: '#/trade', cta: 'Open the terminal' },
  { n: '02', name: 'Options', body: 'Weekly cash-settled options, settled automatically at Friday’s close, or physical options you exercise yourself. Every one is fully collateralised.', to: '#/options', cta: 'Open options' },
  { n: '03', name: 'Vaults', body: 'Deposit a stock and let the vault write a covered call every week. The USDC premium is paid out to depositors.', to: '#/vaults', cta: 'Open vaults' },
]

export default function Home({ reduced }) {
  return (
    <>
      <Hero reduced={reduced} />
      <MarketTicker />
      <section className="section" aria-labelledby="markets-title">
        <div className="wrap">
          <SectionHead id="markets-title" title="Stocks, on Elysium." sub="EQX tokenized stocks with live on-chain prices from Uniswap v4, next to the exchange price for comparison.">
            <a href="#/markets" className="btn btn-quiet">All markets</a>
          </SectionHead>
          <MarketGrid limit={8} />
        </div>
      </section>
      <StatsSection />
      <section className="section" aria-labelledby="products-title">
        <div className="wrap">
          <SectionHead id="products-title" title="One platform, three ways in." />
          <div className="products">
            {PRODUCTS.map((p) => (
              <a key={p.n} href={p.to} className="product">
                <span className="product-n">{p.n}</span>
                <h3>{p.name}</h3>
                <p>{p.body}</p>
                <span className="product-cta">{p.cta}</span>
              </a>
            ))}
          </div>
        </div>
      </section>
      <BuybackPanel />
      <HowItWorks />
      <Transparency />
      <SecuritySection />
    </>
  );
}
