import type { JobEvent } from "./job-events.js";
import { capMcpResult } from "./mcp.js";

/** A string longer than this is cut in a light page; a diff side longer than `DIFF_LIMIT` is left out. */
export const TRIM_LIMIT = 4 * 1024;
export const DIFF_LIMIT = 16 * 1024;
const TRIM_HEAD = 3 * 1024;
const TRIM_TAIL = 768;
const MCP_LIMIT = 64 * 1024;

/** Keeps the start and the end of a long string, which say the most about a command's output or a file. */
function cut(text: string, limit = TRIM_LIMIT): string {
  if (text.length <= limit) return text;
  // Join into a fresh string so retaining the preview doesn't pin a large backing string in V8.
  return [text.slice(0, TRIM_HEAD), text.slice(-TRIM_TAIL)].join("\n…\n");
}

/** Shortens every long string inside a value (a tool's input), leaving its shape as it was. */
function cutDeep(value: unknown, changed: { yes: boolean }): unknown {
  if (typeof value === "string") {
    const next = cut(value);
    if (next !== value) changed.yes = true;
    return next;
  }
  if (Array.isArray(value)) return value.map((v) => cutDeep(v, changed));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cutDeep(v, changed)]));
  }
  return value;
}

/**
 * The light form of one event: a tool's long input and output strings are cut, a diff side too long to show is left
 * out (a cut one would show a change that wasn't made), and an MCP result's large data is omitted. Marked `trimmed`
 * when anything changed, so the view offers to load the rest.
 */
export function lightenJobEvent(event: JobEvent): JobEvent {
  if (event.kind !== "tool.started" && event.kind !== "tool.output" && event.kind !== "tool.ended")
    return event;
  const changed = { yes: false };
  let next: JobEvent = event;
  if (event.kind === "tool.started") {
    next = { ...event, data: { ...event.data, input: cutDeep(event.data.input, changed) } };
  } else if (event.kind === "tool.output" && event.data.text.length > TRIM_LIMIT) {
    next = { ...event, data: { ...event.data, text: cut(event.data.text) } };
    changed.yes = true;
  } else if (event.kind === "tool.ended") {
    const data = { ...event.data };
    if (data.diff) {
      data.diff = data.diff.map((d) => {
        const sides = (d.before?.length ?? 0) + (d.after?.length ?? 0);
        if (sides <= DIFF_LIMIT && (d.unified?.length ?? 0) <= DIFF_LIMIT) return d;
        changed.yes = true;
        const { before: _before, after: _after, ...rest } = d;
        const unified = d.unified === undefined ? undefined : cut(d.unified, DIFF_LIMIT);
        return sides <= DIFF_LIMIT
          ? { ...d, ...(unified === undefined ? {} : { unified }) }
          : { ...rest, ...(unified === undefined ? {} : { unified }) };
      });
    }
    if (data.result && JSON.stringify(data.result).length > MCP_LIMIT) {
      const capped = capMcpResult(data.result, MCP_LIMIT);
      data.result = {
        ...capped,
        content: capped.content.map((b) =>
          b.type === "text" && typeof b.text === "string" ? { ...b, text: cut(b.text) } : b,
        ),
      };
      changed.yes = true;
    }
    next = { ...event, data };
  }
  return changed.yes ? { ...next, trimmed: true } : event;
}
