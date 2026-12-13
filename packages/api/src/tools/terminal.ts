import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

export const MIN_COLS = 10;
export const MAX_COLS = 500;
export const MIN_ROWS = 2;
export const MAX_ROWS = 200;
export const DEFAULT_COLS = 80;
export const DEFAULT_ROWS = 24;

/** A size a pty accepts: whole numbers inside the limits, the default for anything that isn't a number. */
export function clampTerminalSize(cols: unknown, rows: unknown): { cols: number; rows: number } {
  const fit = (value: unknown, min: number, max: number, fallback: number) =>
    Math.min(max, Math.max(min, Math.floor(Number(value)) || fallback));
  return {
    cols: fit(cols, MIN_COLS, MAX_COLS, DEFAULT_COLS),
    rows: fit(rows, MIN_ROWS, MAX_ROWS, DEFAULT_ROWS),
  };
}

/**
 * A terminal in a space, run as the caller's own Linux user through the guest agent (screens.md section 5).
 * Members only: viewers are refused. Output and input travel on the `terminal:<spaceId>:<terminalId>` topic.
 */

export const terminalOpen = defineTool({
  name: "terminal.open",
  description:
    "Open a terminal in the space's VM as your own Linux user. Subscribe to the returned topic for output and send {data} or {resize} input frames on it.",
  input: z.object({
    cols: z.number().int().min(MIN_COLS).max(MAX_COLS).default(DEFAULT_COLS),
    rows: z.number().int().min(MIN_ROWS).max(MAX_ROWS).default(DEFAULT_ROWS),
    cwd: z.string().optional(),
  }),
  output: z.object({ terminalId: z.string(), topic: z.string() }),
  access: "act",
  exposure: exposedTo("session"),
  scope: "space",
  sink: true,
  auditInput: [],
});

export const terminalRun = defineTool({
  name: "terminal.run",
  description:
    "Run one short, non-interactive shell command as the person in a named running VM space. Pass the project cwd when needed. Returns bounded output and exit code. Stops after 30 seconds. Delegate longer work to a job.",
  input: z.object({ command: z.string().min(1).max(16384), cwd: z.string().min(1).optional() }),
  output: z.object({
    output: z.string(),
    exitCode: z.number().nullable(),
    timedOut: z.boolean(),
    truncated: z.boolean(),
  }),
  access: "act",
  exposure: exposedTo("session"),
  scope: "space",
  sink: true,
  auditInput: [],
});

export const terminalClose = defineTool({
  name: "terminal.close",
  description: "Close a terminal you opened.",
  input: z.object({ terminalId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  access: "act",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: [],
});

export const terminalSummary = z.object({
  terminalId: z.string(),
  topic: z.string(),
  /** The folder it started in. */
  cwd: z.string(),
  openedAt: z.string(),
  /** False once the shell has ended; an ended terminal is listed for a short while, then forgotten. */
  running: z.boolean(),
  jobId: z.string().optional(),
  title: z.string().optional(),
  personId: z.string().optional(),
  controller: z.string().nullable().optional(),
  waiting: z.string().optional(),
  activityAt: z.string().optional(),
  cols: z.number().optional(),
  rows: z.number().optional(),
  exitCode: z.number().nullable().optional(),
});
export type TerminalSummary = z.infer<typeof terminalSummary>;

export const terminalList = defineTool({
  name: "terminal.list",
  annotations: { readOnlyHint: true },
  description:
    "List the terminals you opened in this space that the server still holds, so a reloaded page can attach to them again.",
  input: z.object({}),
  output: z.object({ items: z.array(terminalSummary) }),
  access: "act",
  exposure: exposedTo("session", "job"),
  scope: "space",
});

/** What a terminal topic delivers: one `replay` first, then output bytes as base64 text, then one `exit` event. */
export const terminalEvent = z.discriminatedUnion("type", [
  /**
   * The screen as it is now (base64 escape sequences that redraw it, scrollback included), sent once to every new
   * subscriber before anything else. A client resets its screen and writes this; the `output` events after it
   * continue exactly from it, with nothing doubled or lost.
   */
  z.object({ type: z.literal("replay"), data: z.string() }),
  z.object({ type: z.literal("output"), data: z.string() }),
  z.object({
    type: z.literal("state"),
    session: terminalSummary,
    writable: z.boolean().optional(),
    typing: z.enum(["agent", "person"]).optional(),
  }),
  z.object({ type: z.literal("exit"), code: z.number().int().nullable(), signal: z.string().nullable() }),
  /** Input the server refused (read-only, too large); the subscription carries on. */
  z.object({ type: z.literal("notice"), code: z.string(), message: z.string() }),
]);
export type TerminalEvent = z.infer<typeof terminalEvent>;

/** What a client sends on the topic. */
export const terminalInput = z.union([
  z.object({ data: z.string() }),
  z.object({
    resize: z.object({
      cols: z.number().int().min(MIN_COLS).max(MAX_COLS),
      rows: z.number().int().min(MIN_ROWS).max(MAX_ROWS),
    }),
  }),
]);

export const terminalStart = defineTool({
  name: "terminal.start",
  description:
    "Start an intentional interactive PTY for this job. Use for servers, watchers, REPLs and TUIs. Read with waitFor for readiness, send answers, hand sensitive prompts to the person, and stop when done. Tell the person they can open it under the job in the sidebar.",
  input: terminalOpen.input.extend({
    command: z.string().max(16384).optional(),
    env: z.record(z.string(), z.string()).optional(),
    title: z.string().max(160).optional(),
  }),
  output: terminalOpen.output.extend({ sessionId: z.string() }),
  access: "act",
  exposure: exposedTo("job"),
  scope: "space",
  sink: true,
  auditInput: [],
});

export const TERMINAL_KEYS = {
  Enter: "\r",
  "Ctrl-C": "\x03",
  "Ctrl-D": "\x04",
  Tab: "\t",
  Esc: "\x1b",
  Up: "\x1b[A",
  Down: "\x1b[B",
  Right: "\x1b[C",
  Left: "\x1b[D",
} as const;
const sessionInput = z.object({ sessionId: z.string() });
const ok = z.object({ ok: z.literal(true) });
export const terminalSend = defineTool({
  name: "terminal.send",
  description:
    "Type into this job's terminal. Refused while a person controls it. Never send secrets; use terminal.handToPerson.",
  input: sessionInput.extend({
    input: z.string().max(16384).default(""),
    keys: z
      .array(
        z.enum(
          Object.keys(TERMINAL_KEYS) as [keyof typeof TERMINAL_KEYS, ...Array<keyof typeof TERMINAL_KEYS>],
        ),
      )
      .max(100)
      .optional(),
  }),
  output: ok,
  access: "act",
  exposure: exposedTo("job"),
  scope: "space",
  sink: true,
  auditInput: [],
});
export const terminalRead = defineTool({
  name: "terminal.read",
  description:
    "Read cleaned, bounded output. since is the previous cursor; omitted uses the last read. snapshot returns the current TUI screen. waitFor matches literal text, or regex when regex is true; otherwise wait for idle. Use this instead of sleeping. Person-controlled output is hidden from agents (hidden is true); while hidden, a read waits up to timeoutMs for the person to give it back.",
  input: sessionInput.extend({
    since: z.number().int().nonnegative().optional(),
    snapshot: z.boolean().optional(),
    waitFor: z.string().max(512).optional(),
    regex: z.boolean().optional(),
    timeoutMs: z.number().int().min(0).max(30000).default(1000),
  }),
  output: z.object({
    output: z.string(),
    cursor: z.number(),
    matched: z.boolean(),
    timedOut: z.boolean(),
    truncated: z.boolean(),
    running: z.boolean(),
    exitCode: z.number().nullable(),
    /** A person controls the terminal, so its output is hidden from the agent. */
    hidden: z.boolean().optional(),
    /** A terminal.handToPerson handoff is still waiting for the person. */
    waitingForPerson: z.boolean().optional(),
  }),
  access: "act",
  exposure: exposedTo("job"),
  scope: "space",
  annotations: { readOnlyHint: true },
});
export const terminalStop = defineTool({
  name: "terminal.stop",
  description:
    "Stop this job's terminal: its process and everything it started (background jobs and child processes) end, and the answer comes once they have.",
  input: sessionInput,
  output: ok,
  access: "act",
  exposure: exposedTo("job", "session"),
  scope: "space",
  auditInput: [],
});
export const terminalHandToPerson = defineTool({
  name: "terminal.handToPerson",
  description:
    "Pause agent input and hide output while a person handles a password, 2FA, payment or another sensitive prompt. Never request secrets in chat. The person opens the terminal and presses I'm done when finished. Waits up to about 45 seconds: finished false means they are still busy, so call it again with the same sessionId to keep waiting (it does not ask twice).",
  input: sessionInput.extend({ reason: z.string().min(1).max(1000) }),
  output: ok.extend({
    finished: z.boolean(),
    outcome: z.enum(["finished", "declined", "ended"]).optional(),
    note: z.string(),
  }),
  access: "act",
  exposure: exposedTo("job"),
  scope: "space",
  auditInput: [],
});
export const terminalControl = defineTool({
  name: "terminal.control",
  description:
    "Take control of your terminal or give it back to the agent. Only its owner can hand control to another member.",
  input: sessionInput.extend({ take: z.boolean(), personId: z.string().optional() }),
  output: ok,
  access: "act",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: [],
});
export const terminalRestart = defineTool({
  name: "terminal.restart",
  description: "Stop and restart a terminal's original command, user, environment and working directory.",
  input: sessionInput,
  output: terminalStart.output,
  access: "act",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: [],
});
