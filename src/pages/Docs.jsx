import { CONTRACT_LIST } from '../config/contracts';
import { EQUITIES, UNISWAP, USDG, WETH } from '../config/ink';
import { NETWORK, explorerAddressUrl } from '../config/network';
import { isDemoMarketData } from '../services/marketData';

const SECTIONS = [
  ['overview', 'Overview'], ['markets', 'Markets'], ['trading', 'Spot trading'], ['options', 'Options'], ['vaults', 'Vaults'], ['keeper', 'Keeper and oracle'], ['staking', 'Staking'], ['buyback', 'Buyback'], ['airdrop', 'Airdrop'], ['fees', 'Fees'],
  ['contracts', 'Contracts and tokens'], ['risks', 'Risks'], ['security', 'Security'], ['data', 'Data sources'], ['faq', 'FAQ'],
];

const Addr = ({ a }) => <a className="tabular mono-wrap" href={explorerAddressUrl(a)} target="_blank" rel="noreferrer">{a}</a>;

function Content({ id }) {
  switch (id) {
    case 'markets':
      return (<>
        <h1>Markets</h1>
        <p>Every market is a wrapped xStock on {NETWORK.name} (Backed / Kraken), paired with USDG in its 0.05% Uniswap v3 pool. Each card shows two prices:</p>
        <dl className="doc-dl">
          <dt>Exchange price</dt><dd>{isDemoMarketData ? 'Demo placeholder in this build. Not a quote.' : 'The last trade of the underlying stock from our market data provider (Alpaca, IEX feed on the free plan), refreshed every 15 seconds. Reference only.'}</dd>
          <dt>On-chain price</dt><dd>The mid price of the token’s USDG pool, read straight from the Uniswap v3 pool contract. This is the market you actually trade against.</dd>
        </dl>
        <p>The two can differ, especially outside US market hours or when pool liquidity is thin. The card shows the gap.</p>
        <p><strong>Wrapped xStocks.</strong> xStocks raise holders’ balances when the company pays a dividend, which most DeFi contracts can’t handle, so on-chain markets use the wrapped version (wSPYx, wTSLAx, wPLTRx). The wrapper never changes your balance; instead each wrapped token becomes worth a little more xStock after every dividend. One xStock tracks one share, so one wrapped token is worth slightly more than one share. You can unwrap at any time at <a href="https://defi.xstocks.fi" target="_blank" rel="noreferrer">defi.xstocks.fi</a>.</p>
        <p><strong>Why three stocks.</strong> Other xStocks exist on {NETWORK.name}, but only these three have real liquidity against a stablecoin right now. More will be listed as their pools fill.</p>
      </>);
    case 'trading':
      return (<>
        <h1>Spot trading</h1>
        <p>Trades go straight through Uniswap’s own v3 contracts on {NETWORK.name}. No ChainInk contract sits in between and nothing is held for you.</p>
        <ol>
          <li><strong>Quote.</strong> The terminal asks Uniswap’s QuoterV2 what the pool would pay for your exact amount. Nothing is signed.</li>
          <li><strong>Approve.</strong> You approve the exact amount of this trade (never unlimited) for Uniswap’s SwapRouter02.</li>
          <li><strong>Swap.</strong> SwapRouter02 swaps in the pool and enforces your minimum and a 20-minute deadline. If the price moved past your slippage limit, the transaction reverts and you keep your funds.</li>
        </ol>
        <p>Before your wallet opens, the swap is simulated against the live chain, so most failures (a frozen address, a paused token, slippage) show as a message instead of a failed transaction.</p>
      </>);
    case 'options':
      return (<>
        <h1>Options</h1>
        <p>There are two option markets. Both are fully collateralised covered calls and cash-secured puts on the listed stocks, quoted in USDG per token. Writers set strike, expiry, size and premium; buyers pay the premium.</p>
        <h2>Cash-settled (ChainInkCashOptions)</h2>
        <p>Weekly, expiring Fridays at 21:00 UTC, after the US close. The keeper records each stock’s settlement price S in ChainInkOracle. A call pays (S − K) / S shares per option when S is above the strike K; a put pays K − S USDG when S is below it. Holders claim, writers settle; nobody has to exercise.</p>
        <p>Premiums are held in escrow until expiry. If no settlement price is recorded within 72 hours, the week is void: buyers get their premium back, writers get all their collateral back.</p>
        <h2>Physical (ChainInkOptions)</h2>
        <p>No oracle at all. Holders exercise whenever they like up to expiry by swapping at the strike:</p>
        <dl className="doc-dl">
          <dt>Covered call</dt><dd>The writer locks the shares. The holder may pay strike × size in USDG and receive the shares.</dd>
          <dt>Cash-secured put</dt><dd>The writer locks strike × size in USDG. The holder may deliver the shares and receive the USDG.</dd>
          <dt>Expiry</dt><dd>After expiry the holder can no longer exercise and the writer reclaims whatever collateral is left.</dd>
          <dt>Cancel</dt><dd>A writer can stop selling the unsold part at any time and get that collateral back. Contracts already sold stay live.</dd>
          <dt>Withdraw</dt><dd>Premiums, strike payments and delivered shares are credited to the recipient, who withdraws them. A frozen or blacklisted address therefore can’t block anyone else’s exercise.</dd>
        </dl>
        <p>In the physical market nothing is settled from a price: the holder decides whether exercising is worth it, and every payout is already locked.</p>
        <p><strong>What the owner can and can’t do.</strong> The owner can list stocks, pause new offers and purchases, and set the fee up to a hard cap of 2% of premium. The owner cannot move collateral, change an existing offer, or block exercise, cancel, reclaim or withdraw.</p>
      </>);
    case 'vaults':
      return (<>
        <h1>Vaults</h1>
        <p>Each listed stock has a covered-call vault (ChainInkCallVault). You deposit the stock; every week the keeper writes a cash-settled covered call with the vault’s shares on ChainInkCashOptions. Buyers’ premiums are paid to depositors in USDG.</p>
        <dl className="doc-dl">
          <dt>Rounds</dt><dd>One round per week, expiring Friday 21:00 UTC. After settlement anyone can close the round and process the queues; then the keeper starts the next one.</dd>
          <dt>Deposits and withdrawals</dt><dd>Queued and processed between rounds at a share price that includes the last round’s result, so no one can time their way into a good week or out of a bad one. A queued deposit can be cancelled until it is processed.</dd>
          <dt>Keeper limits</dt><dd>The contract only accepts strikes at least the vault’s minimum distance above a fresh oracle price (default 5%) and a minimum premium. The keeper cannot write in-the-money calls or sell options for nothing.</dd>
          <dt>Risk</dt><dd>If the stock closes above the strike, the vault pays the buyers the gain above the strike in shares. If nobody buys the week’s call, there is no premium that week.</dd>
          <dt>Leaving without the keeper</dt><dd>Closing a finished round and processing queues are open to anyone. A round the keeper never settles turns void after 72 hours and all its collateral comes back.</dd>
        </dl>
      </>);
    case 'keeper':
      return (<>
        <h1>Keeper and oracle</h1>
        <p>There are no public stock price feeds on {NETWORK.name}, so ChainInk runs a keeper: a bot with its own wallet that does the scheduled work. What it can and can’t do is fixed in the contracts.</p>
        <dl className="doc-dl">
          <dt>Prices</dt><dd>It publishes each token’s price to ChainInkOracle: the exchange price of the share times the token’s on-chain xStock ratio. The contract rejects any price more than 10% (the configured maximum, hard-capped at 20%) from the live Uniswap pool price.</dd>
          <dt>Settlement</dt><dd>After each Friday’s close it records one settlement price per stock, once, within 72 hours, under the same check.</dd>
          <dt>Vaults</dt><dd>It closes rounds, processes queues and starts next week’s covered call within the vault’s limits.</dd>
          <dt>Fees</dt><dd>It splits collected fees between stakers and the buyback, and buys and burns the ChainInk token within the buyback contract’s limits.</dd>
          <dt>What it cannot do</dt><dd>Move anyone’s collateral or deposits, change fees, or block claims and withdrawals. If it stops, options and rounds void after 72 hours and everyone is made whole.</dd>
        </dl>
        <p><strong>Trust:</strong> within the 10% band the keeper’s price decides cash-settled payouts. A stolen keeper key could skew one week’s settlement by up to that band. The physical market has no such dependency.</p>
      </>);
    case 'staking':
      return (<>
        <h1>Staking</h1>
        <p>Stake the ChainInk token in ChainInkStaking and earn USDG from the protocol’s fees.</p>
        <ul>
          <li><strong>Where the USDG comes from:</strong> every options fee and vault performance fee goes to ChainInkFeeSplitter. Half is sent to stakers, half to the buyback. While nobody is staking, all of it goes to the buyback.</li>
          <li><strong>Streamed over 7 days:</strong> each payment is paid out second by second over a week, pro rata to stake. Staking just before a payment and leaving right after earns almost nothing, so long-term stakers are not diluted.</li>
          <li><strong>No lock-up:</strong> stake, unstake and claim whenever you like. Nobody, the team included, can move staked tokens or earned USDG anywhere but back to the staker.</li>
          <li><strong>Nothing is lost:</strong> rewards that would have streamed while nobody was staking roll into the next stream.</li>
          <li><strong>Not a promise of yield:</strong> what stakers earn depends entirely on how much fee the protocol takes. No fees, no rewards.</li>
        </ul>
        <p>The token is set once after it launches and can never be changed.</p>
      </>);
    case 'airdrop':
      return (<>
        <h1>Airdrop</h1>
        <p>ChainInkAirdrop hands out the ChainInk token in rounds. Each round is a list of wallets and amounts, locked on-chain when the round starts.</p>
        <ul>
          <li>The round’s tokens move into the contract when it starts, so every round is fully funded.</li>
          <li>Nobody can change a round’s list, total or deadline after it starts.</li>
          <li>Each listed wallet claims its own amount once, on the <a href="#/airdrop">Airdrop page</a>, paying only gas. Claiming never asks you to approve tokens.</li>
          <li>After the deadline only the unclaimed tokens can go back to the team.</li>
        </ul>
      </>);
    case 'buyback':
      return (<>
        <h1>Token buyback and burn</h1>
        <p>The buyback’s share of protocol fees (half, see <a href="#/docs/staking">Staking</a>) goes to ChainBuyback in USDG. The keeper uses it to buy the ChainInk token on Uniswap (v3 or v4, directly or through ETH, wherever the token trades) and burns what it buys, through the token’s burn function or by sending it to 0x…dEaD.</p>
        <ul>
          <li>The contract asks Uniswap’s quoter for the price itself and rejects any buy whose minimum is more than 3% worse.</li>
          <li>Each buy is capped (default 1,000 USDG), so buybacks are spread over time.</li>
          <li>The token is set once, after it launches, and can never be changed. After that, the USDG can only leave by buying the token. If liquidity moves, the owner can point the buyback at another Uniswap pool for the same token; every buy is still checked against Uniswap’s own quote.</li>
          <li>Totals spent and burned are public on the contract and on the home page.</li>
        </ul>
      </>);
    case 'fees':
      return (<>
        <h1>Fees</h1>
        <dl className="doc-dl">
          <dt>Spot trades</dt><dd>No ChainInk fee. You pay the Uniswap pool fee (0.05%), which is already inside the quote, plus a little {NETWORK.nativeCurrency.symbol} gas.</dd>
          <dt>Options</dt><dd>A protocol fee on premium in both markets, shown on the Options page and readable from each contract (<code>feeBps</code>, currently 1%). Hard-capped in code at 2%. No fee on exercise, claims, cancels or withdrawals.</dd>
          <dt>Vaults</dt><dd>A performance fee on premium earned (currently 10%, capped at 20%). No deposit or withdrawal fee.</dd>
          <dt>Where fees go</dt><dd>Every fee goes to ChainInkFeeSplitter: half is streamed to stakers in USDG, half buys and burns the ChainInk token. While nobody is staking, all of it goes to the buyback.</dd>
        </dl>
      </>);
    case 'contracts':
      return (<>
        <h1>Contracts and tokens</h1>
        <p>Every address the app reads from or sends to, with a link to the <a href={NETWORK.explorerUrl} target="_blank" rel="noreferrer">{NETWORK.name} explorer</a>.</p>
        <h2>ChainInk</h2>
        <div className="contract-table">
          {CONTRACT_LIST.map((c) => (
            <div key={c.key} className="contract-row">
              <span>{c.label}</span>
              <span className={c.address ? '' : 'dim'}>{c.address ? <Addr a={c.address} /> : 'Not deployed yet'}</span>
            </div>
          ))}
        </div>
        <h2>Uniswap (official {NETWORK.name} deployment)</h2>
        <div className="contract-table">
          {[['SwapRouter02 (spot trades)', UNISWAP.swapRouter02], ['QuoterV2', UNISWAP.quoterV2], ['V3 Factory', UNISWAP.v3Factory], ['Universal Router', UNISWAP.universalRouter], ['V4 Quoter', UNISWAP.v4Quoter], ['Permit2', UNISWAP.permit2]].map(([l, a]) => (
            <div key={l} className="contract-row"><span>{l}</span><span><Addr a={a} /></span></div>
          ))}
        </div>
        <h2>Tokens</h2>
        <div className="contract-table">
          {[USDG, WETH].map((t) => <div key={t.symbol} className="contract-row"><span>{t.symbol}</span><span><Addr a={t.address} /></span></div>)}
          {EQUITIES.map((t) => <div key={t.symbol} className="contract-row"><span>{t.ticker} · Wrapped {t.name} xStock</span><span><Addr a={t.address} /></span></div>)}
          {EQUITIES.map((t) => <div key={`${t.symbol}-pool`} className="contract-row"><span>{t.ticker}/USDG pool (0.05%)</span><span><Addr a={t.pool.address} /></span></div>)}
        </div>
        <h2>Network</h2>
        <dl className="doc-dl">
          <dt>Name</dt><dd>{NETWORK.name} (Kraken’s Ethereum L2, OP Stack)</dd>
          <dt>Chain ID</dt><dd>{NETWORK.chainId} ({NETWORK.chainIdHex})</dd>
          <dt>RPC</dt><dd className="mono-wrap">{NETWORK.rpcUrl}</dd>
          <dt>Gas token</dt><dd>{NETWORK.nativeCurrency.symbol}</dd>
        </dl>
      </>);
    case 'risks':
      return (<>
        <h1>Risks</h1>
        <ul>
          <li><strong>Issuer controls.</strong> xStocks and their wrappers are issued by Backed (a Kraken company). The issuer can pause the tokens, freeze individual addresses and upgrade the contracts. A frozen address cannot move its tokens anywhere, including into or out of ChainInk.</li>
          <li><strong>Eligibility.</strong> xStocks are not offered to US persons and some other countries. Check what applies where you live before you trade.</li>
          <li><strong>Stablecoin.</strong> Prices, premiums and payouts are in USDG (Global Dollar, issued by Paxos), not USDC, because that is where the stock liquidity is on Ink.</li>
          <li><strong>Liquidity.</strong> The pools are young and thin. Large orders move the price; always read the price impact.</li>
          <li><strong>Price gaps.</strong> The on-chain price can drift from the exchange price, most of all when US markets are closed.</li>
          <li><strong>Options.</strong> Writers can be exercised against at any time before expiry. A call writer gives up gains above the strike; a put writer may buy below the market. A buyer can lose the whole premium.</li>
          <li><strong>Keeper prices.</strong> Cash-settled options and vault rounds settle on the keeper’s price, which the contract only accepts within 10% of the Uniswap pool. Thin pools can move, and a compromised keeper could skew a settlement within that band.</li>
          <li><strong>Vaults.</strong> Covered calls give up gains above the strike, and premiums depend on someone buying the week’s calls.</li>
          <li><strong>Smart contracts.</strong> Code can have bugs. The contracts have unit, fuzz and mainnet-fork tests, but no external audit yet.</li>
        </ul>
      </>);
    case 'security':
      return (<>
        <h1>Security</h1>
        <p>ChainInk connects to your wallet through the standard EIP-1193 interface. It never asks for your seed phrase or private key, and it stores nothing about your wallet except which wallet you last used.</p>
        <p>Approvals are always for the exact amount of the action, never unlimited. Every transaction is simulated against the live chain before your wallet opens.</p>
        <p>If someone claiming to be ChainInk asks for your seed phrase, it is a scam.</p>
      </>);
    case 'data':
      return (<>
        <h1>Data sources</h1>
        <dl className="doc-dl">
          <dt>Pool prices and quotes</dt><dd>The Uniswap v3 pools and QuoterV2 on {NETWORK.name}, read directly from the public RPC.</dd>
          <dt>Exchange prices and charts</dt><dd>{isDemoMarketData ? 'Demo data in this build.' : 'Alpaca market data (Yahoo Finance as a fallback), served by our /api/markets route. Reference only; never used to settle anything.'}</dd>
          <dt>Options book</dt><dd>Read from the ChainInkOptions and ChainInkCashOptions contracts.</dd>
          <dt>Oracle prices</dt><dd>Published by the keeper to ChainInkOracle from Alpaca exchange data, accepted only within the band around the pool price.</dd>
          <dt>Network status</dt><dd>Block height and gas price from the {NETWORK.name} RPC. Wallet history from the Blockscout explorer API.</dd>
        </dl>
      </>);
    case 'faq':
      return (<>
        <h1>FAQ</h1>
        <h2>Do I need an account?</h2><p>No. Your wallet is your account.</p>
        <h2>What do I need to trade?</h2><p>A browser wallet on {NETWORK.name} (chain {NETWORK.chainId}), some {NETWORK.nativeCurrency.symbol} for gas and USDG to buy with.</p>
        <h2>Why do I confirm twice?</h2><p>Once to approve the exact amount for Uniswap’s SwapRouter02, once for the swap. Approvals are never unlimited, so each trade asks again.</p>
        <h2>How do I get USDG?</h2><p>Bridge or buy USDG on {NETWORK.name}, or swap ETH for USDG on any Ink DEX. Kraken also supports deposits and withdrawals on {NETWORK.name}.</p>
        <h2>Where did Borrow go?</h2><p>Lending needs a price feed trustworthy enough to liquidate people on. A keeper price checked within a 10% band is fine for settling fully collateralised options, but not for liquidations, so Borrow stays off on {NETWORK.name}.</p>
        <h2>Are the prices real?</h2><p>The on-chain price is the live pool. The exchange price is {isDemoMarketData ? 'demo data in this build' : 'live data from our market data provider'}.</p>
      </>);
    default:
      return (<>
        <h1>Overview</h1>
        <p>ChainInk is an interface for tokenized stocks (wrapped xStocks) on {NETWORK.name}, Kraken’s Ethereum L2 (chain ID {NETWORK.chainId}).</p>
        <ul>
          <li><strong>Spot:</strong> buy and sell {EQUITIES.map((e) => e.symbol).join(', ')} against USDG, routed straight through Uniswap v3.</li>
          <li><strong>Options:</strong> weekly cash-settled options settled at Friday’s close, or physical options you exercise yourself. Fully collateralised either way.</li>
          <li><strong>Vaults:</strong> deposit a stock and earn the premium from a covered call written every week.</li>
          <li><strong>Staking:</strong> stake the ChainInk token and earn USDG from protocol fees.</li>
          <li><strong>Buyback and burn:</strong> the other half of every fee buys and burns the ChainInk token.</li>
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
