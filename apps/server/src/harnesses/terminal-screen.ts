import { createRequire } from "node:module";
import xtermHeadless from "@xterm/headless";

const { Terminal } = xtermHeadless;

// The addons are loaded without their type files: those import @xterm/xterm's, which pull the DOM's types into the
// whole server and break Node's (crypto, streams, fetch bodies). These are the only parts used.
type Addon = { activate(terminal: unknown): void; dispose(): void };
const load = createRequire(import.meta.url);
const { SerializeAddon } = load("@xterm/addon-serialize") as {
  SerializeAddon: new () => Addon & { serialize(): string };
};
const { Unicode11Addon } = load("@xterm/addon-unicode11") as { Unicode11Addon: new () => Addon };

/**
 * What a program on a pty shows, as a person would read it. A terminal program redraws only the cells that change
 * and moves the cursor over the rest, so its raw output with the escapes stripped loses letters that were already
 * on the screen ("Request failed" comes out "Requstfailed"). Replaying the output through a terminal emulator gives
 * the screen back whole: the sign-in reads its link and token from here (harnesses.md §6, Claude Code).
 */
export class TerminalScreen {
  private readonly term: InstanceType<typeof Terminal>;
  private readonly serializer = new SerializeAddon();
  private written: Promise<void> = Promise.resolve();

  /** `unicode11` gives the screen the same character widths as a browser terminal that loads Unicode 11. */
  constructor(size: { cols: number; rows: number }, opts: { unicode11?: boolean } = {}) {
    this.term = new Terminal({ ...size, scrollback: 5000, allowProposedApi: true });
    // The headless terminal is the same core as the browser one, without the DOM, so the addons load into it.
    type Loadable = Parameters<typeof this.term.loadAddon>[0];
    this.term.loadAddon(this.serializer as unknown as Loadable);
    if (opts.unicode11) {
      this.term.loadAddon(new Unicode11Addon() as unknown as Loadable);
      this.term.unicode.activeVersion = "11";
    }
  }

  /** `onParsed` runs right after this chunk is on the screen and before the next one is parsed. */
  write(data: string | Uint8Array, onParsed?: () => void): void {
    // Writes are parsed in order, so the last one's callback means everything before it is on the screen too.
    this.written = new Promise((resolve) =>
      this.term.write(data, () => {
        onParsed?.();
        resolve();
      }),
    );
  }

  /** Changes the size once everything written before is on the screen, so a resize never lands mid-chunk. */
  resize(cols: number, rows: number): void {
    this.term.write("", () => this.term.resize(cols, rows));
  }

  /** Escape sequences that redraw the screen and its scrollback exactly, colours and cursor included. */
  serialize(): string {
    return this.serializer.serialize();
  }

  /** Resolves once everything written so far is on the screen. */
  settled(): Promise<void> {
    return this.written;
  }

  /** The screen and its scrollback, one line per row, trailing blanks trimmed. */
  text(): string {
    const buffer = this.term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buffer.length; i += 1) lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
    return lines.join("\n").trimEnd();
  }

  dispose(): void {
    this.term.dispose();
  }
}
