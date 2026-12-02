import { useState } from 'react';
import { CHAIN_TOKEN } from '../config/elysium';
import { explorerAddressUrl } from '../config/network';

/** The official $CHAIN contract address, with copy and explorer links. */
export function ChainCA({ variant = 'inline' }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(CHAIN_TOKEN.address); setCopied(true); setTimeout(() => setCopied(false), 1600); } catch { /* clipboard blocked */ }
  };
  return (
    <div className={`chain-ca chain-ca-${variant}`}>
      <span className="chain-ca-label">$CHAIN CA</span>
      <code className="chain-ca-addr">{CHAIN_TOKEN.address}</code>
      <button type="button" className="chain-ca-btn" onClick={copy} aria-label="Copy $CHAIN contract address">{copied ? 'Copied' : 'Copy'}</button>
      <a className="chain-ca-link" href={explorerAddressUrl(CHAIN_TOKEN.address)} target="_blank" rel="noreferrer">Explorer ↗</a>
      <a className="chain-ca-link" href={CHAIN_TOKEN.launchpad} target="_blank" rel="noreferrer">Buy on Montra ↗</a>
    </div>
  );
}
