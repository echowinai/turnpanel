import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import type { serviceTools } from "@turnpanel/api";

type LogLine = serviceTools.ServiceLogLine;

/** The most of a log file read back for one request, from its end. */
const READ_BACK_BYTES = 4 * 1024 * 1024;
/** A line longer than this is cut, so one runaway line can't fill a file. */
const MAX_LINE = 16 * 1024;

/**
 * A service's log on the host (services.md §5): JSON lines in `<dir>/<id>.log`, moved to `.log.1`, `.log.2`... when
 * the file passes its size, keeping `files` files in all. Output is split into lines per stream, so a line printed
 * in two pieces is still one line.
 */
export class ServiceLogs {
  private readonly partial = new Map<string, string>();

  constructor(
    private readonly dir: string,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private file(id: string, n = 0): string {
    return join(this.dir, n === 0 ? `${id}.log` : `${id}.log.${n}`);
  }

  /**
   * Adds output; answers the whole lines it completed. `flush` ends a stream's last line even without a newline
   * (the process exited).
   */
  write(
    id: string,
    stream: LogLine["stream"],
    text: string,
    retention: { maxKiB: number; files: number },
    flush = false,
    /** Hides secret values, line by line, so a line is never held back waiting for what follows. */
    redact: (line: string) => string = (line) => line,
  ): LogLine[] {
    const key = `${id}\u0000${stream}`;
    const pieces = ((this.partial.get(key) ?? "") + text).split(/\r?\n/);
    let rest = pieces.pop() ?? "";
    if (flush && rest) {
      pieces.push(rest);
      rest = "";
    }
    while (rest.length > MAX_LINE) {
      pieces.push(rest.slice(0, MAX_LINE));
      rest = rest.slice(MAX_LINE);
    }
    if (rest) this.partial.set(key, rest);
    else this.partial.delete(key);
    const at = this.clock().toISOString();
    const lines = pieces.map((p) => ({
      at,
      stream,
      text: redact(p.length > MAX_LINE ? p.slice(0, MAX_LINE) : p),
    }));
    if (lines.length > 0) this.append(id, lines, retention);
    return lines;
  }

  /** TurnPanel's own line about the service: a start, an exit, a health check. */
  system(id: string, text: string, retention: { maxKiB: number; files: number }): LogLine {
    const line: LogLine = { at: this.clock().toISOString(), stream: "system", text };
    this.append(id, [line], retention);
    return line;
  }

  private append(id: string, lines: LogLine[], retention: { maxKiB: number; files: number }): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      const path = this.file(id);
      const size = existsSync(path) ? statSync(path).size : 0;
      if (size > 0 && size >= retention.maxKiB * 1024) this.rotate(id, retention.files);
      appendFileSync(path, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    } catch {
      // A full disk loses log lines, never the service.
    }
  }

  private rotate(id: string, files: number): void {
    rmSync(this.file(id, files - 1), { force: true });
    for (let n = files - 2; n >= 0; n--) {
      if (existsSync(this.file(id, n))) renameSync(this.file(id, n), this.file(id, n + 1));
    }
    // With one file in all, the current one was the oldest and has gone.
    if (files <= 1) rmSync(this.file(id), { force: true });
  }

  /** The last `lines` lines, oldest first, optionally only those containing `grep`. */
  tail(id: string, lines: number, grep?: string): { lines: LogLine[]; truncated: boolean } {
    const out: LogLine[] = [];
    let budget = READ_BACK_BYTES;
    let truncated = false;
    // Newest file first, reading each from its end, until enough lines are found.
    for (let n = 0; budget > 0 && out.length < lines; n++) {
      const path = this.file(id, n);
      if (!existsSync(path)) break;
      const { text, cut } = readEnd(path, budget);
      budget -= text.length;
      const found: LogLine[] = [];
      const raw = text.split("\n");
      // A read that started mid-file starts mid-line too.
      if (cut) raw.shift();
      for (const r of raw) {
        if (!r) continue;
        try {
          const line = JSON.parse(r) as LogLine;
          if (!grep || line.text.includes(grep)) found.push(line);
        } catch {
          // A line cut by a crash mid-write.
        }
      }
      out.unshift(...found);
      if (cut) truncated = true;
    }
    if (out.length > lines) {
      truncated = true;
      return { lines: out.slice(out.length - lines), truncated };
    }
    return { lines: out, truncated };
  }

  remove(id: string): void {
    for (const key of [...this.partial.keys()]) if (key.startsWith(`${id}\u0000`)) this.partial.delete(key);
    for (let n = 0; n <= 10; n++) rmSync(this.file(id, n), { force: true });
  }
}

function readEnd(path: string, max: number): { text: string; cut: boolean } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, max);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    return { text: buf.toString("utf8"), cut: length < size };
  } finally {
    closeSync(fd);
  }
}
