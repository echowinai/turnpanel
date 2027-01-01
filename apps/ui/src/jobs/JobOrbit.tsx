import { memo, useId } from "react";

// Static vector artwork keeps the launch surface independent of network and animation.
export const JobOrbit = memo(function JobOrbit({ compact = false }: { compact?: boolean }) {
  const id = useId();
  return (
    <svg
      aria-hidden="true"
      viewBox={compact ? "270 1 180 162" : "0 0 720 164"}
      className={
        compact
          ? "pointer-events-none size-7 shrink-0 select-none"
          : "pointer-events-none mx-auto w-full max-w-[45rem] select-none"
      }
    >
      <defs>
        <radialGradient id={`${id}-halo`}>
          <stop stopColor="#5684ff" stopOpacity=".22" />
          <stop offset="1" stopColor="#6366f1" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${id}-sphere`} cx=".22" cy=".12" r=".94">
          <stop stopColor="#dcffff" />
          <stop offset=".2" stopColor="#72e7fc" />
          <stop offset=".49" stopColor="#5b83ed" />
          <stop offset=".79" stopColor="#5a44c5" />
          <stop offset="1" stopColor="#221d60" />
        </radialGradient>
        <linearGradient id={`${id}-ring`} x2="1" y2="0">
          <stop stopColor="#7296fa" />
          <stop offset=".36" stopColor="#f2ffff" />
          <stop offset=".68" stopColor="#99f7ff" />
          <stop offset="1" stopColor="#9b86fe" />
        </linearGradient>
        <clipPath id={`${id}-clip`}>
          <circle r="40" />
        </clipPath>
        <path id={`${id}-star`} d="M0 -7 Q1 -1 6 0 Q1 1 0 7 Q-1 1 -6 0 Q-1 -1 0 -7" />
      </defs>
      <ellipse cx="360" cy="83" rx={compact ? 88 : 274} ry="82" fill={`url(#${id}-halo)`} />
      {!compact && (
        <>
          <g fill="none" stroke="currentColor" className="text-sky" strokeOpacity=".19">
            <path d="M38 126 Q228 139 393 82 T683 43" strokeDasharray="2 6" />
            <path d="M106 44 Q248 39 352 87 T619 127" />
          </g>
          <g fill="currentColor" className="text-sky">
            {[
              [75, 94],
              [132, 61],
              [172, 131],
              [210, 38],
              [258, 93],
              [299, 26],
              [326, 140],
              [413, 130],
              [432, 39],
              [459, 97],
              [519, 67],
              [556, 122],
              [589, 31],
              [639, 92],
              [661, 55],
              [229, 121],
              [491, 24],
              [151, 95],
            ].map(([x, y], i) => (
              <circle key={x} cx={x} cy={y} r={i % 3 === 0 ? 1.8 : 1.1} opacity={i % 2 === 0 ? 0.7 : 0.42} />
            ))}
            <use href={`#${id}-star`} x="196" y="81" />
            <use href={`#${id}-star`} x="478" y="47" />
          </g>
        </>
      )}
      <g transform="translate(360 82) rotate(-19)">
        <ellipse rx="78" ry="13" fill="none" stroke={`url(#${id}-ring)`} strokeWidth="2" opacity=".6" />
        <circle r="40" fill={`url(#${id}-sphere)`} />
        <g clipPath={`url(#${id}-clip)`} fill="none" stroke="white" opacity=".18">
          <path d="M-50 -18 Q0 6 50 -18" strokeWidth="8" />
          <path d="M-50 -27 Q0 -3 50 -27 M-50 7 Q0 26 50 7" strokeWidth="2" />
          <path d="M-50 15 Q0 39 50 15" strokeWidth="5" />
        </g>
        <path
          d="M-78 0 A78 13 0 0 0 78 0"
          fill="none"
          stroke={`url(#${id}-ring)`}
          strokeWidth="4"
          strokeLinecap="round"
        />
        <path d="M-86 0 A86 18 0 0 0 86 0" fill="none" stroke="#88cbff" opacity=".5" />
      </g>
      <circle cx="247" cy="117" r="5" fill={`url(#${id}-sphere)`} />
      <circle cx="541" cy="108" r="8" fill={`url(#${id}-sphere)`} />
    </svg>
  );
});
