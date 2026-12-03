import { bindingAvailable, isMac, matches, optionTypes, shortcut } from "../shell/shortcuts";

/** What a key on the terminal surface asks the tabs to do. Everything else goes to the shell. */
export type TerminalAction =
  | { kind: "new" }
  | { kind: "close" }
  | { kind: "next" }
  | { kind: "previous" }
  | { kind: "select"; index: number }
  | { kind: "clear" }
  | { kind: "find" };

type Key = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> &
  Partial<Pick<KeyboardEvent, "code">>;

const letter = (e: Key) => {
  const m = e.code ? /^Key([A-Z])$/.exec(e.code) : null;
  return m ? (m[1] as string) : e.key.toUpperCase();
};
const digit = (e: Key) => {
  const m = e.code ? /^Digit([1-9])$/.exec(e.code) : null;
  if (m) return Number(m[1]);
  return /^[1-9]$/.test(e.key) ? Number(e.key) : null;
};

/**
 * The terminal's own keys (screens.md section 2, Terminal): Ctrl+Shift+T new tab, Ctrl+Shift+W close, Ctrl+Tab and
 * Ctrl+Shift+Tab step, Cmd/Ctrl+1 to 9 pick a tab, Cmd+F or Ctrl+Shift+F finds, and Cmd+K clears on a Mac. Ctrl+C and the rest belong to the shell.
 */
export function terminalAction(e: Key, mac: boolean = isMac()): TerminalAction | null {
  if (e.altKey) return null;
  if (e.ctrlKey && !e.metaKey && e.key === "Tab") return { kind: e.shiftKey ? "previous" : "next" };
  if (e.ctrlKey && e.shiftKey && !e.metaKey) {
    const l = letter(e);
    if (l === "T") return { kind: "new" };
    if (l === "W") return { kind: "close" };
    if (l === "F" && !mac) return { kind: "find" };
  }
  const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (mod && !e.shiftKey) {
    const n = digit(e);
    if (n !== null) return { kind: "select", index: n - 1 };
  }
  if (mac && e.metaKey && !e.ctrlKey && !e.shiftKey && letter(e) === "K") return { kind: "clear" };
  if (mac && e.metaKey && !e.ctrlKey && !e.shiftKey && letter(e) === "F") return { kind: "find" };
  return null;
}

/** The platform's paste shortcut, including the conventional Linux and Windows terminal chord. */
export function pasteShortcut(e: Key, mac: boolean): boolean {
  const mod = mac ? e.metaKey && !e.ctrlKey && !e.shiftKey : e.ctrlKey && !e.metaKey;
  return mod && !e.altKey && letter(e) === "V";
}

/**
 * Keys xterm must not swallow, so the browser or the frame gets them: paste (the browser's own paste event reaches
 * xterm), copy on a Mac, the quick terminal toggle, and Command chords on a Mac, which a shell never sees anyway.
 */
export function passThrough(e: Key, mac: boolean = isMac()): boolean {
  if (
    shortcut("toggleTerminal").keys.some(
      (key) => bindingAvailable(key) && !optionTypes(key, mac) && matches(e, key, mac),
    )
  )
    return true;
  if (mac) return e.metaKey;
  // Ctrl+V and Ctrl+Shift+V paste; Ctrl+Shift+C is handled as copy by the session.
  return pasteShortcut(e, mac);
}

/**
 * The shell-editing chords a Mac terminal has that xterm doesn't send on its own: Option+Backspace erases a word
 * (Ctrl-W), Cmd+Backspace the line before the cursor (Ctrl-U), Cmd+Left and Cmd+Right go to the start and end of the
 * line (Ctrl-A, Ctrl-E). Ctrl chords and every key off a Mac stay xterm's own.
 */
export function macShellEditing(
  e: Pick<KeyboardEvent, "type" | "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  mac: boolean = isMac(),
): string | null {
  if (!mac || e.type !== "keydown" || e.ctrlKey || e.shiftKey) return null;
  if (e.altKey && !e.metaKey && e.key === "Backspace") return "\x17";
  if (!e.metaKey || e.altKey) return null;
  if (e.key === "Backspace") return "\x15";
  if (e.key === "ArrowLeft") return "\x01";
  if (e.key === "ArrowRight") return "\x05";
  return null;
}
