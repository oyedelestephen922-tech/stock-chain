import { useId } from 'react';

/**
 * ChainInk mark: an angular gold "E" whose open frame reads as a chain link,
 * with the middle bar breaking upward into a rising-market arrow.
 */
export function LogoMark({ size = 36, animated = true, title = 'ChainInk' }) {
  const id = useId().replace(/:/g, '');
  return (
    <svg className={`logo-mark${animated ? ' is-animated' : ''}`} width={size} height={size} viewBox="0 0 64 64" role="img" aria-label={title}>
      <defs>
        <linearGradient id={`g${id}`} gradientUnits="userSpaceOnUse" x1="8" y1="4" x2="56" y2="60">
          <stop offset="0" stopColor="#FBE7A8" />
          <stop offset=".45" stopColor="#E2B54A" />
          <stop offset=".75" stopColor="#A9792A" />
          <stop offset="1" stopColor="#F3D27C" />
        </linearGradient>
        <linearGradient id={`s${id}`} gradientUnits="userSpaceOnUse" x1="-40" y1="0" x2="-10" y2="0">
          <stop offset="0" stopColor="#fff" stopOpacity="0" />
          <stop offset=".5" stopColor="#fff" stopOpacity=".85" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
          {animated && <animateTransform attributeName="gradientTransform" type="translate" values="0 0; 130 0; 130 0" keyTimes="0; .35; 1" dur="7s" repeatCount="indefinite" />}
        </linearGradient>
      </defs>
      {[`g${id}`, `s${id}`].map((paint, i) => (
        <g key={paint} className={i ? 'logo-sweep' : undefined} style={i ? { mixBlendMode: 'overlay' } : undefined}>
          <path d="M48 11 L21 11 L13 19 L13 45 L21 53 L48 53" fill="none" stroke={`url(#${paint})`} strokeWidth="5.5" strokeLinejoin="miter" />
          <path d="M35 16 C35 16 45.5 27.5 45.5 35 C45.5 41 40.8 45.5 35 45.5 C29.2 45.5 24.5 41 24.5 35 C24.5 27.5 35 16 35 16 Z" fill={`url(#${paint})`} />
        </g>
      ))}
      <path d="M29 38.5 L33 34.5 L36 37.5 L41 32" fill="none" stroke="#08090B" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function Logo({ size = 34 }) {
  return (
    <span className="logo">
      <LogoMark size={size} />
      <span className="logo-word">Chain<span className="logo-word-accent">Ink</span></span>
    </span>
  );
}
