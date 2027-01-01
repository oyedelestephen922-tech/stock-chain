import { CONTRACT_LIST } from '../config/contracts';
import { UNISWAP } from '../config/ink';
import { NETWORK, explorerAddressUrl } from '../config/network';
import { shortAddress } from '../utils/format';
import { SectionHead } from './SectionHead';

const PILLARS = [
  { title: 'No middleman for spot', body: 'Trades go straight to Uniswap’s own v3 contracts. No ChainInk contract touches your funds.' },
  { title: 'Verified source', body: 'ChainInkOptions is published and verified on the explorer, with its tests in the repository.' },
  { title: 'Pool-checked oracle', body: 'Keeper prices are rejected on-chain if they stray more than 10% from the live Uniswap pool. If no price arrives, options void and everyone is refunded.' },
  { title: 'Fees go to stakers and the burn', body: 'Options and vault fees are capped in code. Half is streamed to stakers in USDG, half goes to a buyback contract that can only spend it buying and burning the ChainInk token.' },
  { title: 'Exact approvals', body: 'You approve exactly what each action needs. Never unlimited.' },
]

export function Transparency() {
  const rows = [...CONTRACT_LIST.filter((c) => !c.key.startsWith('vault-')), { key: 'sr', label: 'Uniswap SwapRouter02', address: UNISWAP.swapRouter02 }, { key: 'q2', label: 'Uniswap QuoterV2', address: UNISWAP.quoterV2 }];
  const deployed = rows.filter((c) => c.address);
  return (
    <section className="section section-verify" aria-labelledby="verify-title">
      <div className="wrap verify">
        <div>
          <SectionHead id="verify-title" title="Built to be verified." sub="Don’t take our word for it. Check the code, the contracts and the transactions yourself." />
          <div className="verify-ctas">
            {deployed[0]
              ? <a className="btn btn-gold" href={explorerAddressUrl(deployed[0].address)} target="_blank" rel="noreferrer">View contract</a>
              : <button className="btn btn-gold" disabled title="No contract is deployed yet">View contract</button>}
            <a className="btn btn-ghost" href={NETWORK.explorerUrl} target="_blank" rel="noreferrer">View on explorer</a>
            <a className="btn btn-quiet" href="#/docs/contracts">Read documentation</a>
          </div>
        </div>
        <div className="verify-board">
          <ul className="pillars">
            {PILLARS.map((p) => <li key={p.title}><h3>{p.title}</h3><p>{p.body}</p></li>)}
          </ul>
          <div className="contract-table" role="table" aria-label="Deployed contracts">
            {rows.map((c) => (
              <div key={c.key} role="row" className="contract-row">
                <span role="cell">{c.label}</span>
                <span role="cell" className={c.address ? 'tabular' : 'dim'}>
                  {c.address ? <a href={explorerAddressUrl(c.address)} target="_blank" rel="noreferrer">{shortAddress(c.address)}</a> : 'Not deployed yet'}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
