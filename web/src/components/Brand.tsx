/** Original MAFIA CLAUDE crown mark (SVG, drawn for this app). */
export function Crown({ size = 48, glow = false }: { size?: number; glow?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" className={glow ? 'crown glow' : 'crown'} aria-hidden>
      <defs>
        <linearGradient id="mcg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#ffe9a3" /><stop offset=".5" stopColor="#f5b82e" /><stop offset="1" stopColor="#b9780f" /></linearGradient>
        <radialGradient id="mcbg" cx=".5" cy=".42" r=".62"><stop offset="0" stopColor="#2c1248" /><stop offset="1" stopColor="#0a0512" /></radialGradient>
        <linearGradient id="mcring" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#c084fc" /><stop offset=".5" stopColor="#f5c542" /><stop offset="1" stopColor="#7c3aed" /></linearGradient>
      </defs>
      <circle cx="32" cy="32" r="30" fill="url(#mcbg)" stroke="url(#mcring)" strokeWidth="2.4" />
      <path d="M15 42 L13 22 L24 31 L32 16 L40 31 L51 22 L49 42 Z" fill="url(#mcg)" stroke="#7a4a05" strokeWidth=".8" strokeLinejoin="round" />
      <rect x="15" y="43" width="34" height="5" rx="1.5" fill="url(#mcg)" stroke="#7a4a05" strokeWidth=".8" />
      <circle cx="13" cy="21" r="2.6" fill="url(#mcg)" /><circle cx="32" cy="14.5" r="2.8" fill="url(#mcg)" /><circle cx="51" cy="21" r="2.6" fill="url(#mcg)" />
    </svg>
  );
}

export function Wordmark({ small = false }: { small?: boolean }) {
  return (
    <span className={small ? 'wordmark small' : 'wordmark'}>
      <span className="wm-mafia">MAFIA</span> <span className="wm-claude">CLAUDE</span>
    </span>
  );
}

/** Subtle purple mountain horizon behind the welcome screen (pure SVG, no images). */
export function Horizon() {
  return (
    <svg className="horizon" viewBox="0 0 1200 300" preserveAspectRatio="xMidYMax slice" aria-hidden>
      <defs>
        <linearGradient id="hz-sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#7c3aed" stopOpacity="0" /><stop offset="1" stopColor="#7c3aed" stopOpacity=".25" /></linearGradient>
        <linearGradient id="hz-m1" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#3b1764" /><stop offset="1" stopColor="#12071f" /></linearGradient>
        <linearGradient id="hz-m2" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#5b21b6" stopOpacity=".7" /><stop offset="1" stopColor="#0d0617" /></linearGradient>
        <radialGradient id="hz-sun" cx=".5" cy="1" r=".5"><stop offset="0" stopColor="#f5c542" stopOpacity=".55" /><stop offset=".35" stopColor="#f59e0b" stopOpacity=".18" /><stop offset="1" stopColor="#f59e0b" stopOpacity="0" /></radialGradient>
      </defs>
      <rect width="1200" height="300" fill="url(#hz-sky)" />
      <ellipse cx="600" cy="300" rx="420" ry="140" fill="url(#hz-sun)" />
      <path d="M0 300 L0 170 L90 120 L160 165 L250 70 L330 150 L420 130 L500 200 L560 230 L640 225 L700 200 L790 120 L860 160 L950 60 L1040 140 L1110 110 L1200 160 L1200 300 Z" fill="url(#hz-m2)" />
      <path d="M0 300 L0 220 L120 180 L210 215 L300 160 L380 230 L470 245 L600 262 L730 245 L820 225 L900 170 L990 215 L1080 185 L1200 225 L1200 300 Z" fill="url(#hz-m1)" />
      <rect y="262" width="1200" height="38" fill="#08040e" opacity=".85" />
      <rect x="430" y="266" width="340" height="1.5" fill="#f5c542" opacity=".35" />
    </svg>
  );
}
