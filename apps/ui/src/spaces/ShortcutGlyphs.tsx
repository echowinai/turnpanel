import { BriefcaseIcon, ClockIcon, Cog6ToothIcon, Squares2X2Icon } from "@heroicons/react/24/solid";
import type { ReactNode } from "react";
import type { SectionId } from "./sections";

// Shared optical size for the launcher and editor. The secondary planes use the tile's own hue.
const tiles: Record<SectionId, { tint: string; mark: ReactNode }> = {
  inbox: {
    tint: "linear-gradient(155deg,#7195ff,#414ad7)",
    mark: (
      <>
        <path opacity=".5" d="M5.5 17 9 9q.6-1.5 2.5-1.5h9Q22.4 7.5 23 9l3.5 8h-6a4.5 4.5 0 0 1-9 0Z" />
        <path d="M5.5 17h6a4.5 4.5 0 0 0 9 0h6v4.5a3 3 0 0 1-3 3h-15a3 3 0 0 1-3-3Z" />
      </>
    ),
  },
  desktop: {
    tint: "linear-gradient(155deg,#36d1cb,#007e93)",
    mark: (
      <>
        <rect x="5" y="6.5" width="22" height="17" rx="3.5" opacity=".38" />
        <path d="M5 12v-2a3.5 3.5 0 0 1 3.5-3.5h15A3.5 3.5 0 0 1 27 10v2Z" />
        <path
          d="m14 14 12.5 5-5.2 1.9 3.5 4.2-2.2 1.8-3.5-4.3-2.8 4.2Z"
          stroke="white"
          strokeLinejoin="round"
        />
      </>
    ),
  },
  files: {
    tint: "linear-gradient(155deg,#5ac7ff,#1764e8)",
    mark: (
      <>
        <path opacity=".53" d="M5 16v-6a3 3 0 0 1 3-3h5l3 3h8a3 3 0 0 1 3 3v3Z" />
        <path d="M5 14.5h22v7.7a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3Z" />
      </>
    ),
  },
  memory: {
    tint: "linear-gradient(155deg,#bd91ff,#7744da)",
    mark: (
      <>
        <path opacity=".55" d="M15 10Q10 7 5 8.5v15Q10 22 15 25Z" />
        <path d="M17 10q5-3 10-1.5v15Q22 22 17 25Z" />
      </>
    ),
  },
  skills: {
    tint: "linear-gradient(155deg,#fb84b5,#cb3586)",
    mark: (
      <>
        <path d="M14 6C15.5 13 17 15 24 17c-7 1.5-8.5 3-10 10-1.5-7-3-8.5-10-10C11 15 12.5 13 14 6Z" />
        <path opacity=".7" d="M23 4q1 4 5 5-4 1-5 5-1-4-5-5 4-1 5-5Z" />
      </>
    ),
  },
  automations: {
    tint: "linear-gradient(155deg,#ffb34f,#ed5a23)",
    mark: (
      <path d="M18.5 5 7 18h8l-1.5 9L25 14h-8Z" stroke="white" strokeWidth="1.6" strokeLinejoin="round" />
    ),
  },
  terminal: {
    tint: "linear-gradient(155deg,#44516a,#172335)",
    mark: (
      <path
        d="m8.5 10 6 6-6 6M17 22h7"
        fill="none"
        stroke="#a3ffe1"
        strokeWidth="2.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    ),
  },
  settings: {
    tint: "linear-gradient(155deg,#95a5bb,#495771)",
    mark: <Cog6ToothIcon x="4" y="4" width="24" height="24" />,
  },
  activity: {
    tint: "linear-gradient(155deg,#8497fb,#5159be)",
    mark: <ClockIcon x="4" y="4" width="24" height="24" />,
  },
  jobs: {
    tint: "linear-gradient(155deg,#53c999,#087e6d)",
    mark: <BriefcaseIcon x="4" y="4" width="24" height="24" />,
  },
  apps: {
    tint: "linear-gradient(155deg,#a497ff,#5356e0)",
    mark: <Squares2X2Icon x="4" y="4" width="24" height="24" />,
  },
  usage: {
    tint: "linear-gradient(155deg,#54bdeb,#076bb3)",
    mark: (
      <path d="M9 23v-5m7 5V13m7 10V8" fill="none" stroke="white" strokeWidth="4" strokeLinecap="round" />
    ),
  },
};

export function ShortcutGlyph({ page, unread }: { page: SectionId; unread: boolean }) {
  const { tint, mark } = tiles[page];
  const alert = page === "inbox" && unread;
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 32 32"
      fill="currentColor"
      className={`size-8 shrink-0 rounded-[9px] text-[#fff] shadow-[inset_0_0_0_1px_#ffffff24] ${alert ? "drop-shadow-[0_0_5px_#ff304e80]" : ""}`}
      style={{ backgroundImage: alert ? "linear-gradient(155deg,#ff747f,#dc163c)" : tint }}
    >
      {mark}
    </svg>
  );
}
