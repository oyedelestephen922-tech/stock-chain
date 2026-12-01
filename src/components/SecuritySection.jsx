import { SectionHead } from './SectionHead';

const POINTS = [
  'Spot trades go straight through Uniswap: no ElyChain contract holds your funds',
  'Exact approvals only, never unlimited',
  'Options are fully collateralised: no oracle, no liquidations',
  'Admins cannot touch collateral or block exercise, cancel or withdraw',
  'No private-key collection, ever',
  'Every action is a public transaction on Elysium',
];

export function SecuritySection() {
  return (
    <section className="section section-security" aria-labelledby="sec-title">
      <div className="wrap security">
        <SectionHead id="sec-title" title="Your assets. Your wallet. Your control." sub="ElyChain is designed so you sign every action yourself. We never hold your keys, and you can verify what the contracts do before using them." />
        <ul className="checks">
          {POINTS.map((p) => (
            <li key={p}><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg>{p}</li>
          ))}
        </ul>
        <p className="disclaimer security-note">Smart contracts and tokenized assets carry risk, including smart contract bugs, thin liquidity, market volatility and loss of funds. EQX stock tokens are issued by EQX, which can freeze addresses and pause or upgrade its tokens, and they are not offered to US persons. Only use what you can afford to lose, and read the docs before you trade.</p>
      </div>
    </section>
  );
}
