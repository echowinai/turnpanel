/** Key names agents and viewers use, as the DevTools protocol wants them. */

export interface KeySpec {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  /** What typing the key inserts, when it inserts anything. */
  text?: string;
}

const NAMED: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: "Enter", vk: 13, text: "\r" },
  Tab: { code: "Tab", vk: 9 },
  Escape: { code: "Escape", vk: 27 },
  Backspace: { code: "Backspace", vk: 8 },
  Delete: { code: "Delete", vk: 46 },
  Insert: { code: "Insert", vk: 45 },
  Home: { code: "Home", vk: 36 },
  End: { code: "End", vk: 35 },
  PageUp: { code: "PageUp", vk: 33 },
  PageDown: { code: "PageDown", vk: 34 },
  ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowRight: { code: "ArrowRight", vk: 39 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  " ": { code: "Space", vk: 32, text: " " },
  Space: { code: "Space", vk: 32, text: " " },
  Shift: { code: "ShiftLeft", vk: 16 },
  Control: { code: "ControlLeft", vk: 17 },
  Alt: { code: "AltLeft", vk: 18 },
  Meta: { code: "MetaLeft", vk: 91 },
};
for (let i = 1; i <= 12; i++) NAMED[`F${i}`] = { code: `F${i}`, vk: 111 + i };

// Windows virtual key codes identify keys, not Unicode characters. In particular, U+002E is
// the Delete key's virtual code (46); the period key is VK_OEM_PERIOD (190).
const SYMBOLS: Record<string, { code: string; vk: number }> = {};
for (const [code, vk, chars] of [
  ["Semicolon", 186, ";:"],
  ["Equal", 187, "=+"],
  ["Comma", 188, ",<"],
  ["Minus", 189, "-_"],
  ["Period", 190, ".>"],
  ["Slash", 191, "/?"],
  ["Backquote", 192, "`~"],
  ["BracketLeft", 219, "[{"],
  ["Backslash", 220, "\\|"],
  ["BracketRight", 221, "]}"],
  ["Quote", 222, "'\""],
  ["Digit1", 49, "!"],
  ["Digit2", 50, "@"],
  ["Digit3", 51, "#"],
  ["Digit4", 52, "$"],
  ["Digit5", 53, "%"],
  ["Digit6", 54, "^"],
  ["Digit7", 55, "&"],
  ["Digit8", 56, "*"],
  ["Digit9", 57, "("],
  ["Digit0", 48, ")"],
] as const)
  for (const char of chars) SYMBOLS[char] = { code, vk };

const ALIASES: Record<string, string> = {
  Return: "Enter",
  Esc: "Escape",
  Del: "Delete",
  Left: "ArrowLeft",
  Right: "ArrowRight",
  Up: "ArrowUp",
  Down: "ArrowDown",
  Ctrl: "Control",
  Cmd: "Meta",
  Command: "Meta",
  Option: "Alt",
};

export const MODIFIER_BITS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

/** The key event for one key name or single character. Unknown names are rejected so a typo isn't typed as text. */
export function keySpec(name: string): KeySpec | null {
  const n = ALIASES[name] ?? name;
  const named = NAMED[n];
  if (named)
    return {
      key: n === "Space" ? " " : n,
      code: named.code,
      windowsVirtualKeyCode: named.vk,
      text: named.text,
    };
  if ([...n].length === 1) {
    const upper = n.toUpperCase();
    if (/^[a-z]$/i.test(n))
      return { key: n, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0), text: n };
    if (/^[0-9]$/.test(n))
      return { key: n, code: `Digit${n}`, windowsVirtualKeyCode: n.charCodeAt(0), text: n };
    const symbol = SYMBOLS[n];
    return { key: n, code: symbol?.code ?? "", windowsVirtualKeyCode: symbol?.vk ?? 0, text: n };
  }
  return null;
}

/** "Control+Shift+A" into modifier bits and the final key. */
export function parseChord(chord: string): { modifiers: number; keys: KeySpec[]; key: KeySpec } | null {
  const parts = chord.length > 1 ? chord.split("+").filter((p) => p.length > 0) : [chord];
  if (parts.length === 0) return null;
  const last = parts[parts.length - 1] as string;
  let modifiers = 0;
  const mods: KeySpec[] = [];
  for (const p of parts.slice(0, -1)) {
    const m = ALIASES[p] ?? p;
    const bit = MODIFIER_BITS[m];
    const spec = keySpec(m);
    if (!bit || !spec) return null;
    modifiers |= bit;
    mods.push(spec);
  }
  const key = keySpec(last);
  if (!key) return null;
  return { modifiers, keys: mods, key };
}

/** One CDP event, shared by live input and browser.pressKey. Explicit commands keep editing
 * shortcuts independent of the operating system running the remote Chromium. */
export function keyEvent(input: {
  action: "down" | "up";
  key: string;
  code?: string;
  modifiers: number;
  text?: string;
}) {
  const spec = keySpec(input.key);
  const command = (input.modifiers & 6) !== 0;
  const text = input.action === "down" && !command ? (input.text ?? spec?.text) : undefined;
  const commands = input.action === "down" ? editingCommands(input.key, input.modifiers) : undefined;
  return {
    type: input.action === "up" ? "keyUp" : text !== undefined ? "keyDown" : "rawKeyDown",
    key: spec?.key ?? input.key,
    code: input.code || spec?.code || "",
    windowsVirtualKeyCode: spec?.windowsVirtualKeyCode ?? 0,
    modifiers: input.modifiers,
    ...(text !== undefined ? { text } : {}),
    ...(commands ? { commands } : {}),
  };
}

function editingCommands(key: string, modifiers: number): string[] | undefined {
  if (!(modifiers & 6) || modifiers & 1) return undefined;
  const shift = (modifiers & 8) !== 0;
  if (key === "ArrowLeft" || key === "ArrowRight") {
    const direction = key === "ArrowLeft" ? "Left" : "Right";
    return [`moveWord${direction}${shift ? "AndModifySelection" : ""}`];
  }
  const commands: Record<string, string> = {
    a: "selectAll",
    c: "copy",
    x: "cut",
    v: "paste",
    z: shift ? "redo" : "undo",
    y: "redo",
  };
  const command = commands[key.toLowerCase()];
  return command ? [command] : undefined;
}
