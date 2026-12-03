import { type CSSProperties, createElement as h, type ReactElement } from "react";

/**
 * The built-in icon set apps draw their visual anchors with (apps.md section 2, the build-apps skill's "Visual
 * anchors"). One outline style on a 24-unit grid with a 2-unit round stroke, drawn in `currentColor` at 16, 20 or
 * 24px, so icons take the colour of the text beside them and switch with the theme. The shapes are bundled in the
 * SDK: nothing is fetched, so they work in the sandbox and offline.
 *
 * Many shapes follow Lucide (https://lucide.dev), used under its ISC licence:
 * Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT). All other
 * copyright (c) for Lucide are held by Lucide Contributors 2022. Permission to use, copy, modify, and/or distribute
 * this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and
 * this permission notice appear in all copies. THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL
 * WARRANTIES WITH REGARD TO THIS SOFTWARE.
 */

/** A path's `d`, or a circle or rectangle on the 24-unit grid. */
export type IconShape =
  | string
  | { circle: [cx: number, cy: number, r: number] }
  | { rect: [x: number, y: number, width: number, height: number, radius?: number] };

const circle = (cx: number, cy: number, r: number): IconShape => ({ circle: [cx, cy, r] });
const rect = (x: number, y: number, width: number, height: number, radius = 2): IconShape => ({
  rect: [x, y, width, height, radius],
});

const ICONS = {
  // Actions
  plus: ["M12 5v14", "M5 12h14"],
  minus: ["M5 12h14"],
  cpu: [rect(6, 6, 12, 12), rect(9, 9, 6, 6, 0), "M9 2v4m6-4v4M9 18v4m6-4v4M2 9h4m-4 6h4m12-6h4m-4 6h4"],
  memory: [rect(2, 6, 20, 11), "M6 9v5m4-5v5m4-5v5m4-5v5M5 17v3m4-3v3m6-3v3m4-3v3"],
  disk: [rect(3, 3, 18, 18), "M3 15h18M7 18h.01M11 18h.01"],
  gpu: [rect(2, 5, 19, 13), circle(12, 11, 4), "M5 18v3m4-3v3m4-3v3m4-3v3M22 5v16"],
  network: [rect(8, 2, 8, 6), rect(2, 17, 7, 5), rect(15, 17, 7, 5), "M12 8v5M5 17v-4h14v4"],
  machine: [rect(2, 3, 20, 14), "M8 21h8m-4-4v4"],
  x: ["M18 6 6 18", "M6 6l12 12"],
  check: ["M20 6 9 17l-5-5"],
  edit: ["M17 3a2.85 2.85 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5Z", "m15 5 4 4"],
  trash: [
    "M3 6h18",
    "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6",
    "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2",
    "M10 11v6",
    "M14 11v6",
  ],
  copy: [rect(9, 9, 13, 13), "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"],
  download: ["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "m7 10 5 5 5-5", "M12 15V3"],
  upload: ["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "m17 8-5-5-5 5", "M12 3v12"],
  "external-link": ["M15 3h6v6", "M10 14 21 3", "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"],
  refresh: ["M21 12a9 9 0 1 1-2.64-6.36L21 8", "M21 3v5h-5"],
  undo: ["M9 14 4 9l5-5", "M4 9h10.5a5.5 5.5 0 0 1 0 11H11"],
  search: [circle(11, 11, 7), "m20 20-3.5-3.5"],
  filter: ["M4 5h16l-6 7.5V19l-4 2v-8.5Z"],
  sort: ["m3 8 4-4 4 4", "M7 4v16", "m21 16-4 4-4-4", "M17 20V4"],
  more: [circle(5, 12, 1), circle(12, 12, 1), circle(19, 12, 1)],
  menu: ["M4 6h16", "M4 12h16", "M4 18h16"],
  settings: [
    "M4 21v-7",
    "M4 10V3",
    "M12 21v-9",
    "M12 8V3",
    "M20 21v-5",
    "M20 12V3",
    "M2 14h4",
    "M10 8h4",
    "M18 16h4",
  ],
  link: [
    "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71",
    "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71",
  ],
  // Direction
  "chevron-down": ["m6 9 6 6 6-6"],
  "chevron-up": ["m18 15-6-6-6 6"],
  "chevron-left": ["m15 18-6-6 6-6"],
  "chevron-right": ["m9 18 6-6-6-6"],
  "arrow-left": ["M19 12H5", "m12 19-7-7 7-7"],
  "arrow-right": ["M5 12h14", "m12 5 7 7-7 7"],
  "arrow-up": ["M12 19V5", "m5 12 7-7 7 7"],
  "arrow-down": ["M12 5v14", "m19 12-7 7-7-7"],
  // Status
  circle: [circle(12, 12, 10)],
  "check-circle": [circle(12, 12, 10), "m9 12 2 2 4-4"],
  info: [circle(12, 12, 10), "M12 16v-4", "M12 8h.01"],
  warning: [
    "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z",
    "M12 9v4",
    "M12 17h.01",
  ],
  "alert-circle": [circle(12, 12, 10), "M12 8v4", "M12 16h.01"],
  help: [circle(12, 12, 10), "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3", "M12 17h.01"],
  clock: [circle(12, 12, 10), "M12 6v6l4 2"],
  lock: [rect(3, 11, 18, 11), "M7 11V7a5 5 0 0 1 10 0v4"],
  eye: ["M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z", circle(12, 12, 3)],
  // Places and things
  home: ["M3 10.5 12 3l9 7.5", "M5 9v11a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9"],
  inbox: [
    "M22 12h-6l-2 3h-4l-2-3H2",
    "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z",
  ],
  folder: [
    "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
  ],
  file: ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z", "M14 2v6h6"],
  book: ["M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"],
  bookmark: ["m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2Z"],
  calendar: [rect(3, 4, 18, 18), "M16 2v4", "M8 2v4", "M3 10h18"],
  list: ["M8 6h13", "M8 12h13", "M8 18h13", "M3 6h.01", "M3 12h.01", "M3 18h.01"],
  grid: [rect(3, 3, 7, 7, 1), rect(14, 3, 7, 7, 1), rect(14, 14, 7, 7, 1), rect(3, 14, 7, 7, 1)],
  tag: [
    "M12.59 2.59A2 2 0 0 0 11.17 2H4a2 2 0 0 0-2 2v7.17a2 2 0 0 0 .59 1.42l8.7 8.7a2.43 2.43 0 0 0 3.42 0l6.58-6.58a2.43 2.43 0 0 0 0-3.42Z",
    circle(7.5, 7.5, 1),
  ],
  star: ["M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01Z"],
  heart: [
    "M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z",
  ],
  flag: ["M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1Z", "M4 22v-7"],
  bell: ["M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9", "M10.3 21a1.94 1.94 0 0 0 3.4 0"],
  mail: [rect(2, 4, 20, 16), "m22 7-10 6L2 7"],
  message: ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"],
  image: [rect(3, 3, 18, 18), circle(9, 9, 2), "m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21"],
  "map-pin": ["M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z", circle(12, 10, 3)],
  globe: [
    circle(12, 12, 10),
    "M2 12h20",
    "M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z",
  ],
  briefcase: [rect(2, 7, 20, 14), "M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"],
  // People
  user: [circle(12, 8, 4), "M20 21a8 8 0 0 0-16 0"],
  users: [circle(9, 7, 4), "M2 21a7 7 0 0 1 14 0", "M16 3.13a4 4 0 0 1 0 7.75", "M22 21a7 7 0 0 0-4-6.32"],
  // Money
  wallet: [
    "M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1",
    "M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4",
  ],
  receipt: [
    "M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z",
    "M8 8h8",
    "M8 12h8",
    "M8 16h5",
  ],
  "credit-card": [rect(2, 5, 20, 14), "M2 10h20"],
  cart: [
    circle(8, 21, 1),
    circle(19, 21, 1),
    "M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12",
  ],
  // Data
  "chart-bar": ["M3 3v18h18", "M8 17v-4", "M13 17V7", "M18 17v-7"],
  "chart-line": ["M3 3v18h18", "m7 15 4-4 3 3 6-6"],
  "chart-pie": ["M21.21 15.89A10 10 0 1 1 8 2.83", "M22 12A10 10 0 0 0 12 2v10Z"],
  activity: ["M22 12h-4l-3 9L9 3l-3 9H2"],
  target: [circle(12, 12, 10), circle(12, 12, 6), circle(12, 12, 2)],
  trophy: [
    "M6 9H4.5a2.5 2.5 0 0 1 0-5H6",
    "M18 9h1.5a2.5 2.5 0 0 0 0-5H18",
    "M4 22h16",
    "M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22",
    "M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22",
    "M18 2H6v7a6 6 0 0 0 12 0V2Z",
  ],
  // Life
  flame: [
    "M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.07-2.14-.22-4.05 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.15.43-2.29 1-3a2.5 2.5 0 0 0 2.5 2.5Z",
  ],
  droplet: [
    "M12 22a7 7 0 0 0 7-7c0-2-1-3.9-3-5.5s-3.5-4-4-6.5c-.5 2.5-2 4.9-4 6.5C6 11.1 5 13 5 15a7 7 0 0 0 7 7Z",
  ],
  sun: [
    circle(12, 12, 4),
    "M12 2v2",
    "M12 20v2",
    "m4.93 4.93 1.41 1.41",
    "m17.66 17.66 1.41 1.41",
    "M2 12h2",
    "M20 12h2",
    "m6.34 17.66-1.41 1.41",
    "m19.07 4.93-1.41 1.41",
  ],
  moon: ["M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"],
  zap: ["M13 2 3 14h9l-1 8 10-12h-9l1-8Z"],
  utensils: [
    "M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2",
    "M7 2v20",
    "M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7",
  ],
} satisfies Record<string, IconShape[]>;

export type IconName = keyof typeof ICONS;

/** Every icon in the built-in set, in the order above (actions, direction, status, things, people, money, data, life). */
export const iconNames = Object.keys(ICONS) as IconName[];

/** The icon size scale: 16 beside small text and in dense rows, 20 in controls, lists and nav, 24 in tiles and headers. */
export const iconSizes = [16, 20, 24] as const;
export type IconSize = (typeof iconSizes)[number];

export interface IconProps {
  /** A name from `iconNames`. Leave out to draw your own `paths`. */
  name?: IconName;
  /** Your own shapes on the same 24-unit grid with the same stroke, for an icon the set lacks. */
  paths?: readonly IconShape[];
  /** 16, 20 (the default) or 24. */
  size?: IconSize;
  /**
   * What the icon means, for an icon that stands alone (it becomes `role="img"` with this `aria-label`). Leave out
   * beside a visible word: the icon is then hidden from screen readers. An icon-only button can instead carry its
   * own `aria-label`.
   */
  label?: string;
  className?: string;
  style?: CSSProperties;
}

let warned: Set<string> | undefined;

function shape(s: IconShape, key: number): ReactElement {
  if (typeof s === "string") return h("path", { key, d: s });
  if ("circle" in s) {
    const [cx, cy, r] = s.circle;
    return h("circle", { key, cx, cy, r });
  }
  const [x, y, width, height, rx = 2] = s.rect;
  return h("rect", { key, x, y, width, height, rx });
}

/**
 * One icon from the built-in set (or your own `paths`), drawn in `currentColor`. An unknown name draws an empty
 * icon of the same size, so the layout holds, and warns once in the console.
 */
export function Icon({ name, paths, size = 20, label, className, style }: IconProps): ReactElement {
  const shapes: readonly IconShape[] = paths ?? (name && name in ICONS ? ICONS[name] : []);
  if (!paths && name && !(name in ICONS)) {
    warned ??= new Set();
    if (!warned.has(name)) {
      warned.add(name);
      console.warn(`Icon: there is no icon named "${name}". The names are in iconNames.`);
    }
  }
  const a11y = label ? { role: "img", "aria-label": label } : { "aria-hidden": true };
  return h(
    "svg",
    {
      className: className ? `tp-icon ${className}` : "tp-icon",
      "data-icon": name,
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 2,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      focusable: false,
      style,
      ...a11y,
    },
    ...shapes.map(shape),
  );
}
