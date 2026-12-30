import { useId } from "react";

export function InboxGlyph({ unread }: { unread: boolean }) {
  const id = useId();
  return (
    <svg
      viewBox="0 0 64 64"
      aria-hidden="true"
      className={`size-8 shrink-0 ${unread ? "drop-shadow-[0_0_4px_rgba(255,48,74,0.62)]" : ""}`}
    >
      <defs>
        <linearGradient id={`${id}-tray`} x2="0" y2="1">
          <stop stopColor={unread ? "#ffaba1" : "#93eaff"} />
          <stop offset=".45" stopColor={unread ? "#ff5065" : "#479cff"} />
          <stop offset="1" stopColor={unread ? "#ce163d" : "#3643d3"} />
        </linearGradient>
        <linearGradient id={`${id}-paper`} x2="0" y2="1">
          <stop stopColor="white" />
          <stop offset="1" stopColor={unread ? "#ffd6d8" : "#c3dcff"} />
        </linearGradient>
      </defs>
      <path d="M3 39 10 20Q11 16 16 16H48Q53 16 54 20L61 39V48H3Z" fill={`url(#${id}-tray)`} />
      <path d="M7 40 14 21H50L57 40V49H7Z" fill={unread ? "#9e1538" : "#192995"} />
      <g transform="rotate(-8 32 23)">
        <rect x="12" y="7" width="40" height="31" rx="5" fill={`url(#${id}-paper)`} />
        <path
          d="M14 35 32 20 50 35M13 11 29 24Q32 27 35 24L51 11"
          fill="none"
          stroke={unread ? "#e77f87" : "#789edf"}
          strokeWidth="2.5"
        />
        <path d="M14 10 30 22Q32 24 34 22L50 10Z" fill="white" />
      </g>
      <path
        d="M3 39Q3 36 6 36H18C23 36 20 44 28 44H36C44 44 41 36 46 36H58Q61 36 61 39V51Q61 58 54 58H10Q3 58 3 51Z"
        fill={`url(#${id}-tray)`}
      />
      <path
        d="M6 37H18C23 37 20 45 28 45H36C44 45 41 37 46 37H58"
        fill="none"
        stroke="white"
        strokeOpacity=".55"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}
