import type { SVGProps } from "react";

/**
 * Material's drag_indicator (two columns of three dots), drawn in the rail's outline weight: each dot is a 1.5px
 * stroke round a 0.75 radius, like Heroicons' ellipsis, so it sits beside the outline icons above and below it.
 */
export function DragIndicatorIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="currentColor"
      stroke="currentColor"
      strokeWidth={1.5}
      aria-hidden="true"
      {...props}
    >
      {[6, 12, 18].map((y) => (
        <g key={y}>
          <circle cx={9} cy={y} r={0.75} />
          <circle cx={15} cy={y} r={0.75} />
        </g>
      ))}
    </svg>
  );
}
