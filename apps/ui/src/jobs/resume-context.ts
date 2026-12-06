import { formatTokens } from "../design/format";
import type { Snapshot } from "./transcript";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LARGE_CONTEXT = 32_000;

function elapsed(ms: number): string {
  if (ms < MINUTE) return "less than 1 min";
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)} hr`;
  const days = Math.floor(ms / DAY);
  return days === 1 ? "1 day" : `${days} days`;
}

export function resumeContext(
  harness: string,
  { context, lastInputUsage }: Pick<Snapshot, "context" | "lastInputUsage">,
  now: number,
) {
  if (harness !== "claude-code" && harness !== "codex") return null;
  const at = Math.max(
    context ? Date.parse(context.at) : 0,
    lastInputUsage ? Date.parse(lastInputUsage.at) : 0,
  );
  const idle = Number.isFinite(at) && at > 0 ? Math.max(0, now - at) : null;
  const tokens = context?.usedTokens ?? lastInputUsage?.tokens;
  const size =
    tokens === undefined
      ? "Context size unavailable"
      : context
        ? `Context ~${formatTokens(tokens)} / ${formatTokens(context.windowTokens)} tokens`
        : `Last reported input ${formatTokens(tokens)} tokens`;
  // The header's few characters: how full the window is, else the last input.
  const short =
    tokens === undefined
      ? null
      : context && context.windowTokens > 0
        ? `${Math.round((tokens / context.windowTokens) * 100)}% context`
        : `${formatTokens(tokens)} last input`;
  let cache = "Cache expiry unknown";
  if (harness === "claude-code" && idle !== null && tokens) {
    // Claude's documented TTLs are 5 minutes and 1 hour. ACP doesn't identify which applies to this prefix.
    if (idle >= HOUR) cache = "Cache likely expired";
    else if (idle >= 5 * MINUTE)
      cache = `Cache may have expired · up to ~${Math.ceil((HOUR - idle) / MINUTE)} min left`;
    else
      cache = `Estimated expiry in ${Math.ceil((5 * MINUTE - idle) / MINUTE)}–${Math.ceil((HOUR - idle) / MINUTE)} min`;
  }
  // For signed-in Codex the retention policy isn't exposed. A day is an idle-time warning threshold only.
  const stale = idle !== null && idle >= (harness === "claude-code" ? HOUR : DAY);
  const warning =
    stale && tokens !== undefined && tokens >= LARGE_CONTEXT
      ? `This job has been idle for ${elapsed(idle)}. ${
          context
            ? `Continuing may need to reprocess about ${formatTokens(tokens)} tokens of context.`
            : `The last reported input was ${formatTokens(tokens)} tokens. Continuing may use substantial input if the cache has expired.`
        }`
      : null;
  return { size, short, cache, idle: idle === null ? null : elapsed(idle), warning };
}
