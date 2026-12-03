import {
  BookOpenIcon,
  CheckIcon,
  CubeTransparentIcon,
  FolderIcon,
  KeyIcon,
  LockClosedIcon,
  PuzzlePieceIcon,
  ShieldCheckIcon,
  UsersIcon,
  WrenchScrewdriverIcon,
} from "@heroicons/react/24/outline";
import type { ReactNode } from "react";
import { HarnessLogo } from "../harnesses/HarnessLogo";

/**
 * The illustrations of setup, made from the app's own pieces: the harness marks, the heroicons the rest of the
 * app uses and soft gradients from the colour tokens. Nothing here is an image file; all of it is decorative
 * (aria-hidden) because the words beside it say the same.
 */

type Tone = "primary" | "accent" | "nova" | "sky" | "indigo";

/** A soft, tinted stage the illustrations sit on. Built from tokens, so light and dark both read. */
export function Stage({
  tone = "primary",
  className = "h-24 shrink-0 sm:w-44",
  children,
}: {
  tone?: Tone;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      aria-hidden="true"
      className={`relative grid place-items-center overflow-hidden rounded-md ${className}`}
      style={{
        backgroundColor: "var(--color-well)",
        backgroundImage: `radial-gradient(70% 90% at 15% 10%, color-mix(in oklab, var(--color-${tone}) 26%, transparent), transparent 70%), radial-gradient(60% 80% at 90% 100%, color-mix(in oklab, var(--color-accent) 18%, transparent), transparent 70%)`,
      }}
    >
      {children}
    </div>
  );
}

/** A rounded tile holding one mark, lifted a little off the stage. */
function Tile({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <span
      className={`grid size-11 place-items-center rounded-sm bg-sheet text-ink shadow-[0_1px_0_var(--color-line),0_6px_16px_-8px_color-mix(in_oklab,var(--color-ink)_35%,transparent)] ${className}`}
    >
      {children}
    </span>
  );
}

/** Several coding agents side by side: the first value point of both variants. */
export function AgentsArt({ ids = ["claude-code", "codex", "cursor", "opencode"] }: { ids?: string[] }) {
  const tilt = ["-rotate-6 translate-y-1", "rotate-3 -translate-y-2", "-rotate-3 translate-y-2", "rotate-6"];
  return (
    <Stage tone="primary">
      <span className="flex items-center gap-2">
        {ids.slice(0, 4).map((id, i) => (
          <Tile key={id} className={`!size-9 ${tilt[i % tilt.length] ?? ""}`}>
            <HarnessLogo id={id} label={id} className="size-6" />
          </Tile>
        ))}
      </span>
    </Stage>
  );
}

/** A space as a sandbox: a dashed boundary with the work inside it and a lock on the wall. */
export function SandboxArt({ tone = "accent" }: { tone?: Tone }) {
  return (
    <Stage tone={tone}>
      <span className="relative grid h-[4.25rem] w-32 place-items-center rounded-md border-[1.5px] border-dashed border-ink-subtle/55 bg-sheet/70">
        <span className="flex items-center gap-2">
          <Tile className="!size-9">
            <FolderIcon className="size-5 text-accent-deep" />
          </Tile>
          <Tile className="!size-9">
            <HarnessLogo id="pi" label="pi" className="size-5" />
          </Tile>
        </span>
        <span className="absolute -right-3 -top-3 grid size-7 place-items-center rounded-full bg-accent text-sheet shadow-sm">
          <LockClosedIcon className="size-4" />
        </span>
      </span>
    </Stage>
  );
}

/** A small app window with a puzzle piece: your own tools, built with the App SDK. */
export function ToolsArt() {
  return (
    <Stage tone="nova">
      <span className="relative flex h-[4.25rem] w-32 flex-col overflow-hidden rounded-md bg-sheet shadow-[0_1px_0_var(--color-line),0_8px_20px_-10px_color-mix(in_oklab,var(--color-ink)_40%,transparent)]">
        <span className="flex items-center gap-1 border-b border-line px-2 py-1.5">
          <span className="size-1.5 rounded-full bg-nova/70" />
          <span className="size-1.5 rounded-full bg-highlight" />
          <span className="size-1.5 rounded-full bg-accent" />
        </span>
        <span className="flex flex-1 items-center gap-2 px-3">
          <PuzzlePieceIcon className="size-6 text-nova" />
          <span className="flex flex-1 flex-col gap-1.5">
            <span className="h-1.5 w-full rounded-full bg-line" />
            <span className="h-1.5 w-2/3 rounded-full bg-line" />
          </span>
        </span>
      </span>
      <WrenchScrewdriverIcon className="absolute bottom-3 right-6 size-7 rotate-12 text-primary/80" />
    </Stage>
  );
}

/** A team: avatars around a workspace. */
export function TeamArt() {
  const faces = [
    ["A", "bg-primary text-primary-content"],
    ["B", "bg-accent text-sheet"],
    ["C", "bg-nova text-sheet"],
  ] as const;
  return (
    <Stage tone="sky">
      <span className="flex items-center">
        {faces.map(([letter, tone], i) => (
          <span
            key={letter}
            className={`-ml-2 grid size-11 place-items-center rounded-full border-2 border-sheet font-display text-body font-semibold first:ml-0 ${tone}`}
            style={{ zIndex: 3 - i }}
          >
            {letter}
          </span>
        ))}
        <UsersIcon className="ml-3 size-7 text-ink-muted" />
      </span>
    </Stage>
  );
}

/** Sign-in and SSO: a key and a shield. */
export function SignInArt() {
  return (
    <Stage tone="indigo">
      <span className="flex items-center gap-3">
        <Tile>
          <KeyIcon className="size-6 text-indigo" />
        </Tile>
        <span aria-hidden="true" className="h-px w-5 border-t-[1.5px] border-dashed border-ink-subtle/55" />
        <Tile>
          <ShieldCheckIcon className="size-6 text-accent-deep" />
        </Tile>
      </span>
    </Stage>
  );
}

/** A card of the welcome page: an illustration, a title and a line. */
export function ValueCard({
  art,
  title,
  stacked = false,
  children,
}: {
  art: ReactNode;
  title: string;
  /** Picture above the words at every width, for a grid of cards. */
  stacked?: boolean;
  children: ReactNode;
}) {
  return (
    <li
      className={`flex flex-col gap-3 rounded-lg border border-line bg-sheet p-2.5 ${stacked ? "[&>div:first-child]:sm:w-full" : "sm:flex-row sm:items-center"}`}
    >
      {art}
      <div className="flex min-w-0 flex-col gap-1 px-1.5 pb-1 sm:py-1 sm:pr-3">
        <h2 className="font-display text-body font-semibold text-ink">{title}</h2>
        <p className="text-ui text-ink-muted">{children}</p>
      </div>
    </li>
  );
}

/** The done page's mark: a check landing in a ring of the agent marks. */
export function DoneArt() {
  return (
    <Stage tone="accent" className="h-36 w-full">
      <span className="relative grid size-20 place-items-center rounded-full bg-accent text-sheet shadow-[0_10px_30px_-10px_color-mix(in_oklab,var(--color-accent)_80%,transparent)]">
        <CheckIcon className="size-10" strokeWidth={2.5} />
      </span>
      <Tile className="absolute left-[16%] top-[22%] -rotate-6 !size-9">
        <HarnessLogo id="claude-code" label="Claude Code" className="size-5" />
      </Tile>
      <Tile className="absolute right-[16%] top-[18%] rotate-6 !size-9">
        <HarnessLogo id="codex" label="Codex" className="size-5" />
      </Tile>
      <Tile className="absolute bottom-[16%] right-[24%] -rotate-3 !size-9">
        <CubeTransparentIcon className="size-5 text-accent-deep" />
      </Tile>
    </Stage>
  );
}

/** What a space holds: its agents, files, memory and tools, in one rounded boundary. */
export function SpaceDiagram() {
  const parts = [
    ["Agents", <HarnessLogo key="a" id="claude-code" label="Agents" className="size-5" />],
    ["Files", <FolderIcon key="f" className="size-5 text-accent-deep" />],
    ["Memory", <BookOpenIcon key="m" className="size-5 text-indigo" />],
    ["Tools", <WrenchScrewdriverIcon key="t" className="size-5 text-nova" />],
  ] as const;
  return (
    <Stage tone="primary" className="h-24 shrink-0 sm:w-48">
      <span className="grid grid-cols-2 gap-1.5 rounded-md border-[1.5px] border-dashed border-ink-subtle/55 bg-sheet/70 p-1.5">
        {parts.map(([label, icon]) => (
          <span
            key={label}
            className="flex items-center gap-1.5 rounded-sm bg-sheet px-2 py-1 text-micro font-medium text-ink"
          >
            {icon}
            {label}
          </span>
        ))}
      </span>
    </Stage>
  );
}
