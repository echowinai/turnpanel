/**
 * The one registry of keyboard shortcuts. The key handler, the shortcuts sheet and the command palette all read
 * this list, so a binding can't be documented in one place and bound in another.
 *
 * Ported from v1's keyboard model (v1 `lib/keyboard-shortcuts.ts`): `Mod` is Command on a Mac and Control
 * elsewhere, chords with a modifier fire wherever focus is unless the entry says otherwise, and bare keys
 * (such as `?`) are ignored while typing. On a Mac, Option with a letter types a character (é, ñ, ø), so those
 * chords are left to a text field (`optionTypes`); Option with a digit or punctuation fires there too.
 */

import { inDesktopShell } from "./desktop";

export type ShortcutId =
  | "previousJob"
  | "nextJob"
  | "palette"
  | "quickNav"
  | "spaceSearch"
  | "newJob"
  | "toggleLeft"
  | "toggleRight"
  | "toggleTerminal"
  | "settings"
  | "archiveJob"
  | "focusComposer"
  | "stopTurn"
  | "help"
  | "space1"
  | "space2"
  | "space3"
  | "space4"
  | "space5"
  | "space6"
  | "space7"
  | "space8"
  | "space9";

export const SHORTCUT_GROUPS = ["Search and navigation", "Spaces", "Jobs", "Layout", "Help"] as const;
export type ShortcutGroup = (typeof SHORTCUT_GROUPS)[number];

export interface ShortcutDef {
  id: ShortcutId;
  /** What it does, in the words the sheet and palette show. */
  label: string;
  group: ShortcutGroup;
  /** First is the one shown; the rest are aliases that work where the first can't (a browser tab). */
  keys: readonly string[];
  /** Fires while a text field has focus. Bare keys never do. */
  inInput: boolean;
  /** Also works in an empty text field, without taking editing keys from a draft. */
  emptyInput?: boolean;
}

const spaceDigit = (n: number): ShortcutDef => ({
  id: `space${n}` as ShortcutId,
  label: `Switch to space ${n}`,
  group: "Spaces",
  keys: [`Alt+${n}`, `Mod+${n}`],
  inInput: true,
});

export const SHORTCUTS: readonly ShortcutDef[] = [
  {
    id: "palette",
    label: "Search conversations across spaces",
    group: "Search and navigation",
    keys: ["Mod+K"],
    inInput: true,
  },
  {
    id: "quickNav",
    label: "Go to an item or action",
    group: "Search and navigation",
    keys: ["Alt+P", "Mod+P"],
    inInput: true,
  },
  {
    id: "spaceSearch",
    label: "Search spaces",
    group: "Spaces",
    keys: ["Alt+S"],
    inInput: true,
  },
  {
    id: "settings",
    label: "Open space settings",
    group: "Search and navigation",
    keys: ["Mod+,", "Alt+M"],
    inInput: true,
  },
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(spaceDigit),
  {
    id: "newJob",
    label: "New job",
    group: "Jobs",
    keys: ["Mod+N", "Alt+'", "Alt+N"],
    inInput: true,
  },
  {
    id: "previousJob",
    label: "Previous job",
    group: "Jobs",
    keys: ["Mod+["],
    inInput: false,
    emptyInput: true,
  },
  {
    id: "nextJob",
    label: "Next job",
    group: "Jobs",
    keys: ["Mod+]"],
    inInput: false,
    emptyInput: true,
  },
  {
    id: "archiveJob",
    label: "Archive the open job",
    group: "Jobs",
    keys: ["Alt+Shift+X", "Ctrl+E"],
    inInput: false,
  },
  {
    id: "focusComposer",
    label: "Focus the message box",
    group: "Jobs",
    keys: ["Alt+C", "Mod+Shift+L"],
    inInput: true,
  },
  {
    id: "stopTurn",
    label: "Stop the running turn",
    group: "Jobs",
    keys: ["Alt+Shift+Q", "Mod+Shift+X"],
    inInput: true,
  },
  {
    id: "toggleLeft",
    label: "Show or hide the space panel",
    group: "Layout",
    keys: ["Alt+,", "Mod+B"],
    inInput: true,
  },
  {
    id: "toggleRight",
    label: "Show or hide recent jobs",
    group: "Layout",
    keys: ["Alt+.", "Alt+R", "Mod+."],
    inInput: true,
  },
  {
    id: "toggleTerminal",
    label: "Show or hide the quick terminal",
    group: "Layout",
    keys: ["Alt+T", "Ctrl+`"],
    inInput: true,
  },
  { id: "help", label: "Keyboard shortcuts", group: "Help", keys: ["Mod+/", "?"], inInput: false },
];

/** Keys the page leaves to the browser or a dialog; the sheet lists them so nobody wonders. */
export const NATIVE_KEYS: readonly { label: string; keys: string }[] = [
  { label: "Close the open sheet, menu or palette", keys: "Escape" },
  { label: "Go back or forward", keys: "Alt+Left / Alt+Right" },
  { label: "Find in the page", keys: "Mod+F" },
  { label: "Zoom in, out or reset", keys: "Mod+= / Mod+- / Mod+0" },
];

export const shortcut = (id: ShortcutId): ShortcutDef => {
  const found = SHORTCUTS.find((s) => s.id === id);
  if (!found) throw new Error(`Unknown shortcut ${id}`);
  return found;
};

export const isMac = (): boolean =>
  typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent);

type KeyEventLike = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> &
  Partial<Pick<KeyboardEvent, "code">>;

/** The first configured binding that can run in this surface. */
export function shortcutHint(id: ShortcutId): string {
  return formatBinding(shortcut(id).keys.find(bindingAvailable));
}

/** The punctuation keys by their physical code, which Option on a Mac would otherwise turn into "≤" or "≥". */
const PUNCTUATION: Record<string, string> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
};

/**
 * The key half of an event. Letters and digits read the physical key, because Option on a Mac types "å", and so
 * does punctuation held with Option alone.
 */
export function eventKey(e: KeyEventLike): string {
  const letter = e.code ? /^Key([A-Z])$/.exec(e.code) : null;
  if (letter) return letter[1] as string;
  const digit = e.code ? /^Digit([0-9])$/.exec(e.code) : null;
  if (digit) return digit[1] as string;
  const mark = e.code ? PUNCTUATION[e.code] : undefined;
  if (e.altKey && !e.shiftKey && mark) return mark;
  // The space bar's key is a blank, which would read as nothing in a binding.
  if (e.key === " " || e.code === "Space") return "Space";
  if (e.key === "+") return "Plus";
  return e.key.length === 1 ? e.key.toUpperCase() : e.key;
}

/** Whether an event is exactly this binding (`Mod+Shift+L`, `Alt+1`, `?`). */
export function matches(e: KeyEventLike, binding: string, mac: boolean = isMac()): boolean {
  const parts = binding.split("+");
  const key = parts[parts.length - 1] as string;
  // Without a Command key, Ctrl is the primary modifier, so "Ctrl+E" and "Mod+E" are the same chord there.
  const want = new Set(parts.slice(0, -1).map((p) => (!mac && p === "Ctrl" ? "Mod" : p)));
  const have = new Set<string>();
  if (mac) {
    if (e.metaKey) have.add("Mod");
    if (e.ctrlKey) have.add("Ctrl");
  } else {
    if (e.ctrlKey) have.add("Mod");
    if (e.metaKey) have.add("Meta");
  }
  if (e.altKey) have.add("Alt");
  // A symbol such as "?" already implies Shift on most layouts, so Shift is not compared for it.
  const isSymbol = key.length === 1 && !/[A-Za-z0-9]/.test(key);
  if (e.shiftKey && !isSymbol) have.add("Shift");
  if (isSymbol) want.delete("Shift");
  if (want.size !== have.size || [...want].some((w) => !have.has(w))) return false;
  return eventKey(e) === (key.length === 1 ? key.toUpperCase() : key);
}

/** Browser-reserved chords stay native, including when someone binds a different action to one. */
export function isDesktopBinding(binding: string): boolean {
  return /^(?:Mod|Ctrl)\+(?:[1-9]|N|\[|\])$/.test(binding);
}

export function bindingAvailable(binding: string): boolean {
  return inDesktopShell() || !isDesktopBinding(binding);
}

/**
 * Whether a binding is Option with a key that types something on a Mac: a letter (é, ñ, ø), the space bar or an
 * editing key such as an arrow. Those stay with a text field; Option with a digit or punctuation does not.
 */
export function optionTypes(binding: string, mac: boolean = isMac()): boolean {
  if (!mac || !binding.startsWith("Alt+")) return false;
  const key = binding.split("+").at(-1) ?? "";
  return !(key.length === 1 && !/[A-Za-z]/.test(key));
}

/** The shortcut an event triggers, if any. `typing` is whether focus is in a text field. */
export function shortcutFor(
  e: KeyEventLike,
  typing: boolean,
  mac: boolean = isMac(),
  emptyInput = false,
): ShortcutId | null {
  for (const def of SHORTCUTS) {
    for (const binding of def.keys) {
      if (!bindingAvailable(binding)) continue;
      const bare = !/^(Mod|Ctrl|Alt)\+/.test(binding);
      if (typing && (bare || (!def.inInput && !(def.emptyInput && emptyInput)))) continue;
      if (typing && optionTypes(binding, mac)) continue;
      if (matches(e, binding, mac)) return def.id;
    }
  }
  return null;
}

/**
 * The chords an app's page relays to this window while focus is inside it (the host's key script): every current
 * binding held with Command, Control or Alt. Bare keys stay with the app, since there they are someone typing.
 */
export function relayedChords(
  defs: readonly ShortcutDef[] = SHORTCUTS,
  mac = isMac(),
): { binding: string; inInput: boolean; emptyInput?: boolean }[] {
  return defs.flatMap((def) =>
    def.keys
      .filter((b) => /^(Mod|Ctrl|Alt)\+/.test(b) && bindingAvailable(b))
      .map((binding) => ({
        binding,
        inInput: def.inInput && !optionTypes(binding, mac),
        ...(def.emptyInput && !optionTypes(binding, mac) ? { emptyInput: true } : {}),
      })),
  );
}

/** True for a text field, textarea, select or editable element: where bare keys must be left alone. */
export function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

export function isEmptyInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement) || !isTyping(target)) return false;
  if (target.closest("[data-terminal-surface]")) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return target.value === "";
  const editor = target.closest<HTMLElement>('[contenteditable="true"]');
  return editor !== null && editor.textContent === "";
}

const MAC_NAMES: Record<string, string> = { Mod: "⌘", Ctrl: "⌃", Alt: "⌥", Shift: "⇧" };
const PC_NAMES: Record<string, string> = { Mod: "Ctrl", Ctrl: "Ctrl", Alt: "Alt", Shift: "Shift" };

/** One label per key, in order, for drawing keycaps: `["⌘", "K"]` or `["Ctrl", "K"]`. */
export function keyLabels(binding: string, mac: boolean = isMac()): string[] {
  const names = mac ? MAC_NAMES : PC_NAMES;
  return binding
    .split("+")
    .map((p) => names[p] ?? (p.length === 1 ? p.toUpperCase() : p === "Plus" ? "+" : p.replace("Arrow", "")));
}

/** A binding as one string for tooltips and the palette: `⌘K` on a Mac, `Ctrl+K` elsewhere. */
export function formatBinding(binding: string | undefined, mac: boolean = isMac()): string {
  return binding ? keyLabels(binding, mac).join(mac ? "" : "+") : "";
}

/** Bindings that two entries both claim, as "a and b share Mod+K" strings. Empty when the registry is sound. */
export function findClashes(defs: readonly ShortcutDef[] = SHORTCUTS): string[] {
  const seen = new Map<string, ShortcutId>();
  const clashes: string[] = [];
  for (const def of defs) {
    for (const binding of def.keys) {
      const other = seen.get(binding);
      if (other) clashes.push(`${other} and ${def.id} share ${binding}`);
      else seen.set(binding, def.id);
    }
  }
  return clashes;
}

export type ShortcutOverrides = Partial<Record<ShortcutId, readonly string[]>>;

const OVERRIDES_KEY = "turnpanel.ui.shortcuts";
const DEFAULT_KEYS = new Map<ShortcutId, readonly string[]>(SHORTCUTS.map((d) => [d.id, d.keys]));
export const SHORTCUTS_CHANGED = "turnpanel:shortcuts-changed";

export const defaultKeys = (id: ShortcutId): readonly string[] => DEFAULT_KEYS.get(id) ?? [];

/** On non-Macs Ctrl and Mod describe the same chord. Shift is implicit for punctuation. */
function bindingIdentity(binding: string): string {
  const parts = binding.split("+");
  const key = parts.pop() ?? "";
  return [
    ...parts
      .filter((part) => part !== "Shift" || key.length !== 1 || /[A-Za-z0-9]/.test(key))
      .map((part) => (!isMac() && part === "Ctrl" ? "Mod" : part))
      .sort(),
    key,
  ].join("+");
}

function uniqueBindings(bindings: readonly string[]): string[] {
  const seen = new Set<string>();
  return bindings.filter((binding) => {
    const identity = bindingIdentity(binding);
    if (!binding || seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

/** A saved binding takes precedence over a default introduced by an update. */
export function applyShortcutOverrides(overrides: ShortcutOverrides): void {
  const claimed = new Set(Object.values(overrides).flatMap((keys) => keys.map(bindingIdentity)));
  for (const def of SHORTCUTS) {
    def.keys = overrides[def.id] ?? defaultKeys(def.id).filter((key) => !claimed.has(bindingIdentity(key)));
  }
}

export function loadShortcutOverrides(): ShortcutOverrides {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(OVERRIDES_KEY) ?? "{}");
    if (!raw || typeof raw !== "object") return {};
    const out: ShortcutOverrides = {};
    for (const [id, value] of Object.entries(raw)) {
      if (!DEFAULT_KEYS.has(id as ShortcutId)) continue;
      // Earlier versions stored a single string, with an empty string meaning unbound.
      if (typeof value === "string") out[id as ShortcutId] = value ? [value] : [];
      else if (Array.isArray(value) && value.every((key) => typeof key === "string")) {
        out[id as ShortcutId] = uniqueBindings(value);
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveShortcutOverrides(overrides: ShortcutOverrides): void {
  try {
    if (Object.keys(overrides).length === 0) window.localStorage.removeItem(OVERRIDES_KEY);
    else window.localStorage.setItem(OVERRIDES_KEY, JSON.stringify(overrides));
  } catch {
    // The current window still gets the new bindings if storage is unavailable.
  }
  applyShortcutOverrides(overrides);
  window.dispatchEvent(new Event(SHORTCUTS_CHANGED));
}

if (typeof window !== "undefined") {
  applyShortcutOverrides(loadShortcutOverrides());
  window.addEventListener("storage", (event) => {
    if (event.key !== OVERRIDES_KEY && event.key !== null) return;
    applyShortcutOverrides(loadShortcutOverrides());
    window.dispatchEvent(new Event(SHORTCUTS_CHANGED));
  });
}

/** What a recorded key press means as a binding, or why it can't be one. */
export type Recording = { kind: "shortcut"; binding: string } | { kind: "needModifier" };

const MODIFIER_KEYS = new Set(["Meta", "Control", "Alt", "Shift", "AltGraph", "OS"]);
export const isModifierKey = (key: string): boolean => MODIFIER_KEYS.has(key);

/** Turns a key press into `Mod+Shift+L` form. A binding needs Command, Control or Alt, so it works while typing. */
export function bindingFromEvent(e: KeyEventLike, mac: boolean = isMac()): Recording {
  const mods: string[] = [];
  if (mac ? e.metaKey : e.ctrlKey) mods.push("Mod");
  if (mac && e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (mods.length === 0) return { kind: "needModifier" };
  if (e.shiftKey) mods.push("Shift");
  return { kind: "shortcut", binding: [...mods, eventKey(e)].join("+") };
}

export function sameBinding(first: string, second: string): boolean {
  return bindingIdentity(first) === bindingIdentity(second);
}

/** The other entry that already uses this binding, if any. */
export function bindingTakenBy(binding: string, except: ShortcutId): ShortcutDef | undefined {
  const identity = bindingIdentity(binding);
  return SHORTCUTS.find((d) => d.id !== except && d.keys.some((key) => bindingIdentity(key) === identity));
}

/**
 * A binding in the system's global shortcut grammar (`CommandOrControl+Shift+Space`), for the desktop shell to
 * register. Keys keep their names, which the shell's parser reads as they are; null for an empty binding.
 */
export function acceleratorFor(binding: string): string | null {
  if (!binding) return null;
  const parts = binding.split("+");
  const key = parts[parts.length - 1] as string;
  const names: Record<string, string> = {
    Mod: "CommandOrControl",
    Ctrl: "Control",
    Alt: "Alt",
    Shift: "Shift",
    Meta: "Super",
  };
  const mods = parts.slice(0, -1).map((p) => names[p]);
  if (mods.length === 0 || mods.some((m) => m === undefined) || !key) return null;
  return [...mods, key].join("+");
}

/** Whether letting go of this key ends a hold of the binding: it is one of the binding's keys, modifiers included. */
export function releasesBinding(e: KeyEventLike, binding: string, mac: boolean = isMac()): boolean {
  if (!binding) return false;
  const parts = binding.split("+");
  const key = parts[parts.length - 1] as string;
  if (isModifierKey(e.key)) {
    return parts.slice(0, -1).some((p) => {
      if (p === "Mod") return e.key === (mac ? "Meta" : "Control");
      if (p === "Ctrl") return e.key === "Control";
      return e.key === p;
    });
  }
  return eventKey(e) === (key.length === 1 ? key.toUpperCase() : key);
}
