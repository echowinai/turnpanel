/**
 * Choosing Always allow asks once per job or space (ticket #133, harnesses.md §7): after a person confirms it for a
 * job, or as a space's starting mode on the new job page, choosing it there again doesn't ask. Kept on this device.
 */
const KEY = "turnpanel.alwaysAllowConfirmed";
/** The most scopes kept: the oldest go first. */
const LIMIT = 200;

function read(): string[] {
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string") : [];
  } catch {
    return [];
  }
}

/** Whether Always allow was already confirmed for this scope (`job:<id>` or `space:<id>`). */
export function alwaysAllowConfirmed(scope: string): boolean {
  return read().includes(scope);
}

/** Records that the person confirmed Always allow for this scope. */
export function rememberAlwaysAllow(scope: string): void {
  try {
    const scopes = [...read().filter((s) => s !== scope), scope].slice(-LIMIT);
    globalThis.localStorage?.setItem(KEY, JSON.stringify(scopes));
  } catch {
    // Storage full or off: it asks again next time, which is the safe way round.
  }
}

/** What the confirmation says, wherever it is asked. */
export const ALWAYS_ALLOW_WARNING = "The agent will run commands and edit files without asking.";

/** Scopes where a typed command asked for Always allow once and was told what it does: the next ask goes ahead. */
const armed = new Set<string>();

/**
 * For a typed `/permissions` command, which can't open a dialog: the first ask in a scope that isn't confirmed only
 * warns (false); asking again confirms it (true).
 */
export function confirmTypedAlwaysAllow(scope: string): boolean {
  if (alwaysAllowConfirmed(scope)) return true;
  if (!armed.has(scope)) {
    armed.add(scope);
    return false;
  }
  armed.delete(scope);
  rememberAlwaysAllow(scope);
  return true;
}
