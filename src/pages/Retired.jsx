import { NETWORK } from '../config/network';

const COPY = {
  vaults: {
    title: 'Vaults are not live on Elysium',
    body: 'The Robinhood Chain vaults priced shares with Chainlink stock feeds. Elysium has no stock price feeds yet, and a vault that cannot price what it holds cannot be made safe, so we did not bring them over.',
  },
  borrow: {
    title: 'Borrowing is not live on Elysium',
    body: 'Lending against stock tokens needs a reliable price to decide when a loan is under-collateralised. Elysium has no stock price feeds yet, so a borrow desk here would rest on prices anyone could move. We did not bring it over.',
  },
};

export default function Retired({ kind }) {
  const c = COPY[kind] || COPY.vaults;
  return (
    <section className="section section-first">
      <div className="wrap docs-body narrow">
        <h1>{c.title}</h1>
        <p>{c.body}</p>
        <p>What you can do on {NETWORK.name} today:</p>
        <ul>
          <li><a href="#/trade">Trade EQX stocks</a> against USDC through Uniswap v4.</li>
          <li><a href="#/options">Write covered calls or cash-secured puts</a> to earn premium on stocks or USDC you already hold. Fully collateralised, no oracle.</li>
        </ul>
      </div>
    </section>
  );
}
