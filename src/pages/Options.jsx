import { SectionHead } from '../components/SectionHead';
import { OptionsSection } from '../components/OptionsSection';

export default function Options() {
  return (
    <>
      <section className="section section-first section-tight">
        <div className="wrap">
          <SectionHead
            title="Options"
            sub="Earn premium on EQX stocks or USDC you already hold by writing covered calls and cash-secured puts, or buy them for defined-risk exposure. Fully collateralised, settled by delivery, no oracle."
          />
        </div>
      </section>
      <section className="section">
        <div className="wrap">
          <OptionsSection />
        </div>
      </section>
    </>
  );
}
