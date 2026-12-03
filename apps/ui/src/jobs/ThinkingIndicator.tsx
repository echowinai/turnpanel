import { useVisibleTick } from "../design/visibility";
import type { ToolCategory } from "./transcript";

/** Complementary copy while a tool runs, so the line doesn't repeat the tool row above it. */
const BY_CATEGORY: Partial<Record<ToolCategory, readonly string[]>> = {
  read: ["Reading lines", "Building context"],
  edit: ["Applying the edit", "Writing the change"],
  search: ["Gathering results", "Reading results"],
  execute: ["Waiting for output", "Watching the process"],
  fetch: ["Loading the page", "Extracting the text"],
  browser: ["Waiting on the page", "Reading the page"],
  turnpanel: ["Waiting for the tool", "Still working"],
};
const IDLE = ["Thinking", "Working on it"] as const;

/**
 * The agent's heartbeat (design.md, motion): an aqua dot on a 1.2s breathing curve, centred in the 20px glyph
 * column so it lines up with the tool and reasoning glyphs above it. While a tool runs the copy cycles through
 * words that complement the row above instead of repeating it.
 */
export function ThinkingIndicator({
  category,
  label: fixed,
}: {
  category?: ToolCategory | undefined;
  /** One phrase in place of the cycling words ("Starting Cursor" while the harness starts). */
  label?: string | undefined;
}) {
  const tick = useVisibleTick(fixed === undefined, 3000);
  const words = (category && BY_CATEGORY[category]) || IDLE;
  const label = fixed ?? words[tick % words.length];
  return (
    <div className="h-7 min-w-0">
      <div className="flex h-full min-w-0 items-center gap-2">
        <span aria-hidden="true" className="inline-flex size-5 shrink-0 items-center justify-center">
          <span className="thinking-dot size-2 rounded-full bg-accent" />
        </span>
        <span className="min-w-0 truncate text-ui text-ink-muted" title={`${label}...`}>
          {label}...
        </span>
      </div>
    </div>
  );
}
