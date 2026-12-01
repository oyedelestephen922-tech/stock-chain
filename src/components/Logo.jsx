import { useId } from 'react';

/**
 * ElyChain mark: an angular gold "E" whose open frame reads as a chain link,
 * with the middle bar breaking upward into a rising-market arrow.
 */
export function LogoMark({ size = 36, animated = true, title = 'ElyChain' }) {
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
          <path d="M22 32 L37 32 L45 24" fill="none" stroke={`url(#${paint})`} strokeWidth="5.5" strokeLinejoin="miter" />
          <path d="M53 16 L50.5 29 L40 18.5 Z" fill={`url(#${paint})`} />
        </g>
      ))}
    </svg>
  );
}

export function Logo({ size = 34 }) {
  return (
    <span className="logo">
      <LogoMark size={size} />
      <span className="logo-word">Ely<span className="logo-word-accent">Chain</span></span>
    </span>
  );
}
