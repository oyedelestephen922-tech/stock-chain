import { NETWORK } from '../config/network';

const COPY = {
  borrow: {
    title: 'Borrowing is not live on Ink',
    body: 'Lending against stock tokens needs a reliable price to decide when a loan is under-collateralised. Ink has no public stock price feeds yet, so a borrow desk here would rest on prices anyone could move. We did not bring it over.',
  },
};

export default function Retired({ kind }) {
  const c = COPY[kind] || COPY.borrow;
  return (
    <section className="section section-first">
      <div className="wrap docs-body narrow">
        <h1>{c.title}</h1>
        <p>{c.body}</p>
        <p>What you can do on {NETWORK.name} today:</p>
        <ul>
          <li><a href="#/trade">Trade stocks</a> against USDG through Uniswap v3.</li>
          <li><a href="#/vaults">Deposit into a covered-call vault</a> and earn weekly option premium on a stock you hold.</li>
          <li><a href="#/options">Write covered calls or cash-secured puts</a> to earn premium on stocks or USDG you already hold. Fully collateralised, no oracle.</li>
        </ul>
      </div>
    </section>
  );
}
