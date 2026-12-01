import { CONTRACT_LIST } from '../config/contracts';
import { EQUITIES, UNISWAP, USDC, WHYPE } from '../config/elysium';
import { NETWORK, explorerAddressUrl } from '../config/network';
import { isDemoMarketData } from '../services/marketData';

const SECTIONS = [
  ['overview', 'Overview'], ['markets', 'Markets'], ['trading', 'Spot trading'], ['options', 'Options'], ['fees', 'Fees'],
  ['contracts', 'Contracts and tokens'], ['risks', 'Risks'], ['security', 'Security'], ['data', 'Data sources'], ['faq', 'FAQ'],
];

const Addr = ({ a }) => <a className="tabular mono-wrap" href={explorerAddressUrl(a)} target="_blank" rel="noreferrer">{a}</a>;

function Content({ id }) {
  switch (id) {
    case 'markets':
      return (<>
        <h1>Markets</h1>
        <p>Every market is an EQX tokenized stock on {NETWORK.name}, paired with USDC in a Uniswap v4 pool. Each card shows two prices:</p>
        <dl className="doc-dl">
          <dt>Exchange price</dt><dd>{isDemoMarketData ? 'Demo placeholder in this build. Not a quote.' : 'The last trade of the underlying stock from our market data provider (Alpaca, IEX feed on the free plan), refreshed every 15 seconds. Reference only.'}</dd>
          <dt>On-chain price</dt><dd>The mid price of the EQX/USDC pool, read from Uniswap’s StateView contract. This is the market you actually trade against.</dd>
        </dl>
        <p>The two can differ, especially outside US market hours or when pool liquidity is thin. The card shows the gap.</p>
      </>);
    case 'trading':
      return (<>
        <h1>Spot trading</h1>
        <p>Trades go straight through Uniswap’s own v4 contracts on {NETWORK.name}. No ElyChain contract sits in between and nothing is held for you.</p>
        <ol>
          <li><strong>Quote.</strong> The terminal asks Uniswap’s V4 Quoter what the pool would pay for your exact amount. Nothing is signed.</li>
          <li><strong>Approve.</strong> The first time, you approve the exact amount (never unlimited) for Uniswap’s Permit2 contract.</li>
          <li><strong>Permit.</strong> You sign a Permit2 message that lets the Universal Router move only this amount, and only for 30 minutes. It costs no gas.</li>
          <li><strong>Swap.</strong> The Universal Router swaps in the pool and enforces your minimum. If the price moved past your slippage limit, the transaction reverts and you keep your funds.</li>
        </ol>
        <p>Before your wallet opens, the swap is simulated against the live chain, so most failures (a frozen address, a paused token, slippage) show as a message instead of a failed transaction.</p>
      </>);
    case 'options':
      return (<>
        <h1>Options</h1>
        <p>ElyOptions lists covered calls and cash-secured puts on EQX stocks, quoted in USDC. Writers set strike, expiry, size and premium. Buyers pay the premium and can exercise any time up to expiry.</p>
        <dl className="doc-dl">
          <dt>Covered call</dt><dd>The writer locks the shares. The holder may pay strike × size in USDC and receive the shares.</dd>
          <dt>Cash-secured put</dt><dd>The writer locks strike × size in USDC. The holder may deliver the shares and receive the USDC.</dd>
          <dt>Expiry</dt><dd>After expiry the holder can no longer exercise and the writer reclaims whatever collateral is left.</dd>
          <dt>Cancel</dt><dd>A writer can stop selling the unsold part at any time and get that collateral back. Contracts already sold stay live.</dd>
          <dt>Withdraw</dt><dd>Premiums, strike payments and delivered shares are credited to the recipient, who withdraws them. A frozen or blacklisted address therefore can’t block anyone else’s exercise.</dd>
        </dl>
        <p><strong>No oracle.</strong> Nothing is settled from a price feed. Elysium has no stock price feeds, and a contract that relies on one can be drained when the feed is wrong. Here the holder decides whether exercising is worth it, and every payout is already locked.</p>
        <p><strong>What the owner can and can’t do.</strong> The owner can list stocks, pause new offers and purchases, and set the fee up to a hard cap of 2% of premium. The owner cannot move collateral, change an existing offer, or block exercise, cancel, reclaim or withdraw.</p>
      </>);
    case 'fees':
      return (<>
        <h1>Fees</h1>
        <dl className="doc-dl">
          <dt>Spot trades</dt><dd>No ElyChain fee. You pay the Uniswap pool fee, which EQX’s hook sets per swap and which is already inside the quote, plus {NETWORK.nativeCurrency.symbol} gas.</dd>
          <dt>Options</dt><dd>A protocol fee on the premium a buyer pays, shown on the Options page and readable from the contract (<code>feeBps</code>). Hard-capped in code at 2%. No fee on exercise, cancel, reclaim or withdraw.</dd>
        </dl>
      </>);
    case 'contracts':
      return (<>
        <h1>Contracts and tokens</h1>
        <p>Every address the app reads from or sends to, with a link to the <a href={NETWORK.explorerUrl} target="_blank" rel="noreferrer">{NETWORK.name} explorer</a>.</p>
        <h2>ElyChain</h2>
        <div className="contract-table">
          {CONTRACT_LIST.map((c) => (
            <div key={c.key} className="contract-row">
              <span>{c.label}</span>
              <span className={c.address ? '' : 'dim'}>{c.address ? <Addr a={c.address} /> : 'Not deployed yet'}</span>
            </div>
          ))}
        </div>
        <h2>Uniswap (official Elysium deployment)</h2>
        <div className="contract-table">
          {[['Universal Router', UNISWAP.universalRouter], ['Permit2', UNISWAP.permit2], ['V4 Quoter', UNISWAP.v4Quoter], ['StateView', UNISWAP.stateView], ['PoolManager', UNISWAP.poolManager]].map(([l, a]) => (
            <div key={l} className="contract-row"><span>{l}</span><span><Addr a={a} /></span></div>
          ))}
        </div>
        <h2>Tokens</h2>
        <div className="contract-table">
          {[USDC, WHYPE].map((t) => <div key={t.symbol} className="contract-row"><span>{t.symbol}</span><span><Addr a={t.address} /></span></div>)}
          {EQUITIES.map((t) => <div key={t.symbol} className="contract-row"><span>{t.ticker} · {t.name}</span><span><Addr a={t.address} /></span></div>)}
        </div>
        <h2>Network</h2>
        <dl className="doc-dl">
          <dt>Name</dt><dd>{NETWORK.name} (Kinetiq’s L2 for Hyperliquid)</dd>
          <dt>Chain ID</dt><dd>{NETWORK.chainId} ({NETWORK.chainIdHex})</dd>
          <dt>RPC</dt><dd className="mono-wrap">{NETWORK.rpcUrl}</dd>
          <dt>Gas token</dt><dd>{NETWORK.nativeCurrency.symbol}</dd>
        </dl>
      </>);
    case 'risks':
      return (<>
        <h1>Risks</h1>
        <ul>
          <li><strong>Issuer controls.</strong> EQX stock tokens are issued by EQX. EQX can freeze individual addresses, and a Safe it controls can pause and upgrade the tokens with no timelock. A frozen address cannot move its tokens anywhere, including into or out of ElyChain.</li>
          <li><strong>Eligibility.</strong> EQX tokens are not offered to US persons. Check what applies where you live before you trade.</li>
          <li><strong>Liquidity.</strong> The pools are young and thin. Large orders move the price; always read the price impact.</li>
          <li><strong>Price gaps.</strong> The on-chain price can drift from the exchange price, most of all when US markets are closed.</li>
          <li><strong>Options.</strong> Writers can be exercised against at any time before expiry. A call writer gives up gains above the strike; a put writer may buy below the market. A buyer can lose the whole premium.</li>
          <li><strong>Smart contracts.</strong> Code can have bugs. ElyOptions has a test suite, including fuzz tests and a run against a fork of Elysium mainnet, but has not had an external audit yet.</li>
        </ul>
      </>);
    case 'security':
      return (<>
        <h1>Security</h1>
        <p>ElyChain connects to your wallet through the standard EIP-1193 interface. It never asks for your seed phrase or private key, and it stores nothing about your wallet except which wallet you last used.</p>
        <p>Approvals are always for the exact amount of the action, never unlimited. Every transaction is simulated against the live chain before your wallet opens.</p>
        <p>If someone claiming to be ElyChain asks for your seed phrase, it is a scam.</p>
      </>);
    case 'data':
      return (<>
        <h1>Data sources</h1>
        <dl className="doc-dl">
          <dt>Pool prices and quotes</dt><dd>Uniswap v4 StateView and V4 Quoter on {NETWORK.name}, read directly from the public RPC.</dd>
          <dt>Exchange prices and charts</dt><dd>{isDemoMarketData ? 'Demo data in this build.' : 'Alpaca market data (Yahoo Finance as a fallback), served by our /api/markets route. Reference only; never used to settle anything.'}</dd>
          <dt>Options book</dt><dd>Read from the ElyOptions contract itself.</dd>
          <dt>Network status</dt><dd>Block height and gas price from the {NETWORK.name} RPC. Wallet history from the Blockscout explorer API.</dd>
        </dl>
      </>);
    case 'faq':
      return (<>
        <h1>FAQ</h1>
        <h2>Do I need an account?</h2><p>No. Your wallet is your account.</p>
        <h2>What do I need to trade?</h2><p>A browser wallet on {NETWORK.name} (chain {NETWORK.chainId}), some {NETWORK.nativeCurrency.symbol} for gas and USDC to buy with.</p>
        <h2>Why do I sign twice on my first trade?</h2><p>Once to approve the exact amount for Uniswap’s Permit2, once for a gasless 30-minute permit. Later trades of the same token may need only the permit.</p>
        <h2>Where did Vaults and Borrow go?</h2><p>They depended on stock price feeds that exist on Robinhood Chain but not on {NETWORK.name}. Rather than run them on prices we can’t trust, we left them out.</p>
        <h2>Are the prices real?</h2><p>The on-chain price is the live pool. The exchange price is {isDemoMarketData ? 'demo data in this build' : 'live data from our market data provider'}.</p>
      </>);
    default:
      return (<>
        <h1>Overview</h1>
        <p>ElyChain is an interface for EQX tokenized stocks on {NETWORK.name}, Kinetiq’s EVM L2 for Hyperliquid (chain ID {NETWORK.chainId}).</p>
        <ul>
          <li><strong>Spot:</strong> buy and sell eight stocks against USDC, routed straight through Uniswap v4.</li>
          <li><strong>Options:</strong> write or buy fully collateralised covered calls and cash-secured puts, settled by delivery with no oracle.</li>
        </ul>
        <p>Your assets stay in your wallet until you sign. Every address involved is listed under <a href="#/docs/contracts">Contracts and tokens</a>.</p>
      </>);
  }
}

export default function Docs({ section }) {
  const id = SECTIONS.some(([k]) => k === section) ? section : 'overview';
  return (
    <section className="section section-first">
      <div className="wrap docs">
        <nav className="docs-nav" aria-label="Documentation">
          <label className="docs-select">
            <span className="sr-only">Jump to section</span>
            <select value={id} onChange={(e) => (window.location.hash = `/docs/${e.target.value}`)}>
              {SECTIONS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </label>
          <ul>
            {SECTIONS.map(([k, l]) => (
              <li key={k}><a href={`#/docs/${k}`} className={id === k ? 'is-active' : undefined} aria-current={id === k ? 'page' : undefined}>{l}</a></li>
            ))}
          </ul>
        </nav>
        <article className="docs-body"><Content id={id} /></article>
      </div>
    </section>
  );
}
