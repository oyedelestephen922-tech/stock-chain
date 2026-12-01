import { SectionHead } from './SectionHead';

const STEPS = [
  { n: '01', title: 'Connect', body: 'Connect your wallet and access the ElyChain ecosystem. No account, no email, no custody.' },
  { n: '02', title: 'Choose', body: 'Pick one of eight EQX stocks on Elysium. Buy or sell it, or write or buy an option on it, with the full on-chain quote shown before you sign.' },
  { n: '03', title: 'Settle', body: 'Spot trades settle in one transaction through Uniswap v4. Options settle by swapping shares for USDC at the strike, from collateral already locked on-chain.' },
];

export function HowItWorks() {
  return (
    <section className="section" id="how-it-works" aria-labelledby="how-title">
      <div className="wrap">
        <SectionHead id="how-title" title="Three steps from wallet to settlement." />
        <ol className="steps">
          <span className="steps-line" aria-hidden="true"><i /></span>
          {STEPS.map((s) => (
            <li key={s.n} className="step">
              <span className="step-n">{s.n}</span>
              <h3>{s.title}</h3>
              <p>{s.body}</p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
