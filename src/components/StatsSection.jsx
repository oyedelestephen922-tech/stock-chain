import { useEffect, useRef, useState } from 'react';
import optionsAbi from '../abi/ElyOptions.json';
import { CONTRACTS } from '../config/contracts';
import { EQUITIES } from '../config/elysium';
import { NETWORK } from '../config/network';
import { useAsync } from '../hooks/useAsync';
import { useNetworkStatus, useOnchainPrices } from '../hooks/useData';
import { publicClient } from '../lib/chain';

function CountUp({ value, format }) {
  const [n, setN] = useState(0);
  const done = useRef(false);
  useEffect(() => {
    if (value == null || done.current) return;
    if (document.documentElement.dataset.motion === 'reduced') { setN(value); return; }
    done.current = true;
    const start = performance.now();
    let raf;
    const tick = (t) => { const p = Math.min(1, (t - start) / 1200); setN(value * (1 - Math.pow(1 - p, 3))); if (p < 1) raf = requestAnimationFrame(tick); };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return value == null ? '--' : format(n);
}

/** Live on-chain figures only. Anything we cannot read from the chain is not shown. */
export function StatsSection() {
  const net = useNetworkStatus();
  const pools = useOnchainPrices();
  const book = useAsync(() => (CONTRACTS.options ? publicClient.readContract({ address: CONTRACTS.options, abi: optionsAbi, functionName: 'offerCount' }).then(Number) : Promise.resolve(null)), [], { intervalMs: 30000 });
  const livePools = pools.data ? Object.values(pools.data).filter((p) => p.liquidity > 0n).length : null;
  const stats = [
    { label: 'EQX stocks listed', value: EQUITIES.length, format: (n) => Math.round(n).toString() },
    { label: 'Pools with live liquidity', value: livePools, format: (n) => Math.round(n).toString() },
    { label: 'Option offers written', value: book.data, format: (n) => Math.round(n).toLocaleString(), empty: CONTRACTS.options ? '--' : 'Soon' },
    { label: `${NETWORK.name} block`, value: net.data?.blockNumber, format: (n) => Math.round(n).toLocaleString() },
  ];
  return (
    <section className="stats" aria-label="On-chain metrics">
      <div className="wrap stats-inner">
        {stats.map((s) => (
          <div key={s.label} className="stat">
            <span className="stat-value tabular">{s.value == null ? (s.empty || '--') : <CountUp value={s.value} format={s.format} />}</span>
            <span className="stat-label">{s.label}</span>
          </div>
        ))}
      </div>
      <p className="wrap stats-note">Read live from {NETWORK.name}: the Uniswap v4 pools, the options contract and the latest block.</p>
    </section>
  );
}
