import type { Item } from "../jobs/transcript";

/**
 * Whether a job has used TurnPanel's browser: any harness's browser tool, or the registry's through tools_call.
 * Harnesses on ACP (Cursor, OpenCode, Grok) send no tool name, only a title such as "turnpanel: browser_navigate",
 * so the title is read too.
 */
export function jobUsedBrowser(items: readonly Item[]): boolean {
  return items.some((i) => {
    if (i.type !== "tool") return false;
    if (/(^|[^a-z])browser[._]/i.test(i.name) || /(^|[^a-z])browser[._]/i.test(i.title)) return true;
    const target = (i.input as { name?: unknown } | null)?.name;
    return typeof target === "string" && target.startsWith("browser.");
  });
}
