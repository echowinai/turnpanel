import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { HarnessProcess, ProcessLauncher } from "../harnesses/types.js";

export interface StdioStart {
  user: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  label: string;
}

const STDERR_KEEP = 4000;

/**
 * Speaks MCP over a process the ProcessLauncher started, which in a space is the guest agent
 * starting it inside the VM (integrations.md §4). Same framing as the SDK's own stdio transport:
 * one JSON message per line.
 */
export class LauncherTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private proc: HarnessProcess | undefined;
  private readonly buffer = new ReadBuffer();
  private stderrTail = "";
  private closing = false;

  constructor(
    private readonly launcher: ProcessLauncher,
    private readonly start_: StdioStart,
  ) {}

  /** The end of what the server printed on stderr, for error messages. */
  get stderr(): string {
    return this.stderrTail.trim();
  }

  async start(): Promise<void> {
    const proc = await this.launcher.start(this.start_);
    this.proc = proc;
    void this.pump(proc);
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stderr) {
        this.stderrTail = (this.stderrTail + decoder.decode(chunk, { stream: true })).slice(-STDERR_KEEP);
      }
    })().catch(() => undefined);
  }

  private async pump(proc: HarnessProcess): Promise<void> {
    try {
      for await (const chunk of proc.stdout) {
        this.buffer.append(Buffer.from(chunk));
        for (;;) {
          const message = this.buffer.readMessage();
          if (!message) break;
          this.onmessage?.(message);
        }
      }
    } catch (err) {
      this.onerror?.(err as Error);
    }
    await proc.exited;
    this.proc = undefined;
    this.onclose?.();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (!this.proc) throw new Error(`${this.start_.label} isn't running.`);
    await this.proc.write(serializeMessage(message));
  }

  async close(): Promise<void> {
    const proc = this.proc;
    if (!proc || this.closing) return;
    this.closing = true;
    await proc.closeStdin().catch(() => undefined);
    // Polite first, then firm: a server that ignores the end of its input still has to go.
    const gone = (ms: number) =>
      Promise.race([
        proc.exited.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), ms)),
      ]);
    if (await gone(1500)) return;
    await proc.signal("SIGTERM").catch(() => undefined);
    if (await gone(2000)) return;
    await proc.signal("SIGKILL").catch(() => undefined);
  }
}
