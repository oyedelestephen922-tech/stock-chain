import { useState } from 'react';
import { CHAIN_TOKEN } from '../config/ink';
import { explorerAddressUrl } from '../config/network';

/** The official token contract address with copy and explorer links, or a "coming soon" notice before launch. */
export function ChainCA({ variant = 'inline' }) {
  const [copied, setCopied] = useState(false);
  const sym = `$${CHAIN_TOKEN.symbol}`;
  if (!CHAIN_TOKEN.address) {
    // Not launched yet: never show an address, only where it will launch.
    if (!CHAIN_TOKEN.launchpad) return null;
    return (
      <div className={`chain-ca chain-ca-${variant} chain-ca-soon`}>
        <span className="chain-ca-label">{sym}</span>
        <span>coming soon on</span>
        <a className="chain-ca-link" href={CHAIN_TOKEN.launchpad} target="_blank" rel="noreferrer">{CHAIN_TOKEN.launchpadName || CHAIN_TOKEN.launchpad.replace(/^https?:\/\/(www\.)?/, '')} ↗</a>
        {variant === 'bar' && <span className="chain-ca-note">The only official contract address will be posted here and on our X.</span>}
      </div>
    );
  }
  const copy = async () => {
    try { await navigator.clipboard.writeText(CHAIN_TOKEN.address); setCopied(true); setTimeout(() => setCopied(false), 1600); } catch { /* clipboard blocked */ }
  };
  return (
    <div className={`chain-ca chain-ca-${variant}`}>
      <span className="chain-ca-label">{sym} CA</span>
      <code className="chain-ca-addr">{CHAIN_TOKEN.address}</code>
      <button type="button" className="chain-ca-btn" onClick={copy} aria-label={`Copy ${sym} contract address`}>{copied ? 'Copied' : 'Copy'}</button>
      <a className="chain-ca-link" href={explorerAddressUrl(CHAIN_TOKEN.address)} target="_blank" rel="noreferrer">Explorer ↗</a>
      {CHAIN_TOKEN.launchpad && <a className="chain-ca-link" href={CHAIN_TOKEN.launchpad} target="_blank" rel="noreferrer">Buy {sym} ↗</a>}
    </div>
  );
}
