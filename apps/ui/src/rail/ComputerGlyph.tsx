import { useId } from "react";

/** A silver display with a miniature aurora wallpaper, shared by Computer's default tiles. */
export function ComputerGlyph() {
  const id = useId();
  return (
    <svg aria-hidden="true" className="size-[0.95em]" viewBox="0 0 64 64">
      <defs>
        <linearGradient id={`${id}-case`} x2="0" y2="1">
          <stop stopColor="#f8fcff" />
          <stop offset=".7" stopColor="#97a6c0" />
          <stop offset=".8" stopColor="#edf4ff" />
          <stop offset="1" stopColor="#acb9ce" />
        </linearGradient>
        <linearGradient id={`${id}-stand`} x2="0" y2="1">
          <stop stopColor="#59657d" />
          <stop offset=".8" stopColor="#dce6f5" />
          <stop offset="1" stopColor="#8998af" />
        </linearGradient>
        <linearGradient id={`${id}-sky`} x2="1" y2=".65">
          <stop stopColor="#211963" />
          <stop offset=".52" stopColor="#7144e9" />
          <stop offset="1" stopColor="#ff99db" />
        </linearGradient>
        <linearGradient id={`${id}-wave`} x2=".85" y2=".6">
          <stop stopColor="#aaffff" />
          <stop offset=".42" stopColor="#25dbff" />
          <stop offset="1" stopColor="#3041e8" />
        </linearGradient>
        <clipPath id={`${id}-glass`}>
          <rect x="6" y="9" width="52" height="30" rx="2.5" />
        </clipPath>
      </defs>
      <path d="M25 46h14l1 8 5 3v2H19v-2l5-3Z" fill={`url(#${id}-stand)`} />
      <path d="M20 58h24" stroke="#e4efff" strokeWidth="2" strokeLinecap="round" />
      <rect
        x="2"
        y="5"
        width="60"
        height="44"
        rx="6"
        fill={`url(#${id}-case)`}
        stroke="#63728f"
        strokeWidth=".8"
      />
      <path d="M3 42V11a5 5 0 0 1 5-5h48a5 5 0 0 1 5 5v31Z" fill="#172036" />
      <g clipPath={`url(#${id}-glass)`}>
        <path fill={`url(#${id}-sky)`} d="M6 9h52v30H6z" />
        <path fill="#e3bbff" d="M6 33C31 34 26 10 58 8v31H6Z" />
        <path fill={`url(#${id}-wave)`} d="M6 32C30 32 33 12 58 10v29H6Z" />
        <path fill="#202095" opacity=".65" d="M19 39C38 37 44 18 58 17v22Z" />
        <path fill="white" opacity=".15" d="M6 9h28L6 27Z" />
      </g>
      <circle cx="32" cy="45.5" r="1.5" fill="#687994" />
    </svg>
  );
}
