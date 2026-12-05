import { PlusIcon } from "@heroicons/react/24/outline";
import type { ReactNode } from "react";
import { type DotLook, StatusDot } from "../design/status-dot";
import { type Connection, caption, monogram, type Target, type TargetSummary } from "./model";

export const DOT: Record<Connection["state"], DotLook> = {
  connected: "ok",
  needs_authorization: "attention",
  failing: "failed",
  disabled: "none",
};

/** The text with the searched part marked. */
export function Highlight({ text, range }: { text: string; range: [number, number] | null }) {
  if (!range) return <>{text}</>;
  return (
    <>
      {text.slice(0, range[0])}
      <mark className="rounded-xs bg-[color-mix(in_oklab,var(--color-splash)_22%,transparent)] text-inherit">
        {text.slice(range[0], range[1])}
      </mark>
      {text.slice(range[1])}
    </>
  );
}

const DIFFICULTY_TONE = {
  easy: "bg-[color-mix(in_oklab,var(--color-accent)_14%,var(--color-sheet))] text-accent-deep",
  medium: "bg-[color-mix(in_oklab,var(--color-sky)_14%,var(--color-sheet))] text-ink",
  hard: "bg-[color-mix(in_oklab,var(--color-warning)_14%,var(--color-sheet))] text-warning-ink",
} as const;

export function DifficultyBadge({ difficulty }: { difficulty: keyof typeof DIFFICULTY_TONE }) {
  return (
    <span
      className={`inline-flex h-5 items-center rounded-sm px-2 text-micro font-medium ${DIFFICULTY_TONE[difficulty]}`}
    >
      {difficulty === "easy" ? "Easy" : difficulty === "medium" ? "Medium" : "Hard"}
    </span>
  );
}

/** A 36px mark on a well: the first letter of the name, in the display face. */
export function TargetMark({ label, size = "md" }: { label: string; size?: "md" | "lg" }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center rounded-sm bg-well font-display font-semibold leading-none text-ink ${size === "lg" ? "size-12 text-h3" : "size-9 text-body"}`}
    >
      {monogram(label)}
    </span>
  );
}

/** One service as a tile: fixed shape, so a grid of them never staggers. */
export function TargetTile({
  target,
  summary,
  selected,
  range,
  onSelect,
}: {
  target: Target;
  summary: TargetSummary;
  selected: boolean;
  range: [number, number] | null;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className={`flex flex-col items-start gap-3 rounded-md p-3 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--color-splash)] ${selected ? "bg-[color-mix(in_oklab,var(--color-splash)_12%,var(--color-sheet))]" : "bg-well hover:bg-wash"}`}
    >
      <span className="flex w-full items-start justify-between gap-2">
        <TargetMark label={target.label} />
        {summary.needsPerson ? <StatusDot look="attention" small /> : null}
        {!summary.needsPerson && summary.connected.length > 0 ? <StatusDot look="ok" small /> : null}
      </span>
      <span className="w-full min-w-0">
        <span className="block truncate text-ui font-medium text-ink">
          <Highlight text={target.label} range={range} />
        </span>
        <span className="block truncate text-micro text-ink-muted">{caption(target, summary)}</span>
      </span>
    </button>
  );
}

/** The last tile in the catalogue: a server it doesn't list, added by its address or command on a page of its own. */
export function CustomTile({ onSelect }: { onSelect: () => void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className="flex flex-col items-start gap-3 rounded-md border border-dashed border-line p-3 text-left transition-colors duration-150 hover:bg-wash focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--color-splash)]"
    >
      <span className="flex size-9 items-center justify-center rounded-sm bg-well text-ink-muted">
        <PlusIcon aria-hidden="true" className="size-5" />
      </span>
      <span className="w-full min-w-0">
        <span className="block truncate text-ui font-medium text-ink">Custom MCP server</span>
        <span className="block truncate text-micro text-ink-muted">Any server by its address</span>
      </span>
    </button>
  );
}

/** The skeleton for a tile: the same frame with bones where the values go. */
export function TileSkeleton() {
  return (
    <div aria-hidden="true" className="flex motion-safe:animate-pulse flex-col gap-3 rounded-md bg-well p-3">
      <span className="size-9 rounded-sm bg-wash" />
      <span className="flex flex-col gap-1">
        <span className="h-4 w-24 rounded-xs bg-wash" />
        <span className="h-3 w-16 rounded-xs bg-wash" />
      </span>
    </div>
  );
}

export const TILE_GRID = "grid grid-cols-[repeat(auto-fill,minmax(148px,1fr))] gap-2";

/** A labelled block of facts, term above value. */
export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-micro font-medium text-ink-subtle">{label}</dt>
      <dd className="text-ui text-ink">{children}</dd>
    </div>
  );
}
