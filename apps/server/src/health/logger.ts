import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { healthTools } from "@turnpanel/api";

const LOG_LEVELS = healthTools.LOG_LEVELS;
type LogLevel = healthTools.LogLevel;

/**
 * Local logs (health.md §3): structured JSON lines under `<data>/node/logs/`, one file series per
 * component, rotated at 10 MB with 10 files kept. Written redacted: secret values, tokens and
 * Authorization headers never reach disk. Logs are diagnostics, not the record; the audit log is.
 */

export const LOG_FILE_BYTES = 10 * 1024 * 1024;
export const LOG_FILES_KEPT = 10;

export interface LogLine {
  time: string;
  level: LogLevel;
  component: string;
  message: string;
  space?: string;
  job?: string;
  data?: Record<string, unknown>;
}

export interface LogContext {
  space?: string | undefined;
  job?: string | undefined;
  [key: string]: unknown;
}

export interface Logger {
  debug(message: string, ctx?: LogContext): void;
  info(message: string, ctx?: LogContext): void;
  warn(message: string, ctx?: LogContext): void;
  error(message: string, ctx?: LogContext): void;
  /** A logger for another component that writes to the same place. */
  child(component: string): Logger;
  /** Writes a line of a space's VM console output, to that space's own file. */
  console(spaceId: string, text: string): void;
}

export interface LoggerOptions {
  /** `<data>/node/logs`. */
  dir: string;
  /** The least serious level written (config `log_level`). */
  level: LogLevel;
  /** Removes secret values from text. Usually the workspace redactor's `redactText`. */
  redactText?: (text: string) => string;
  /** Also print each line to stdout, as in Docker. */
  stdout?: boolean;
  clock?: () => Date;
  maxFileBytes?: number;
  filesKept?: number;
}

const RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

const SENSITIVE_KEY = /token|secret|password|passphrase|authorization|api[-_]?key|cookie|private[-_]?key/i;

/**
 * Shapes of credentials that the workspace's own secret list can't know about: headers and common
 * key formats. A backstop, not a replacement for the redactor.
 */
export function scrubKnownShapes(text: string): string {
  return text
    .replace(/(authorization["']?\s*[:=]\s*["']?)(?:bearer|basic|token)?\s*[^\s"',;]+/gi, "$1[redacted]")
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g, "[redacted]")
    .replace(/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}\b/g, "[redacted]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      "[redacted]",
    );
}

/** A component or space name becomes a file name, so only plain characters are kept. */
export function safeName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+/, "")
    .slice(0, 60);
  return cleaned || "server";
}

class Series {
  private size: number | undefined;

  constructor(
    private readonly file: string,
    private readonly maxBytes: number,
    private readonly kept: number,
  ) {}

  append(line: string): void {
    const bytes = Buffer.byteLength(line, "utf8");
    if (this.size === undefined) {
      mkdirSync(join(this.file, ".."), { recursive: true });
      this.size = existsSync(this.file) ? statSync(this.file).size : 0;
    }
    if (this.size > 0 && this.size + bytes > this.maxBytes) {
      this.rotate();
      this.size = 0;
    }
    appendFileSync(this.file, line, { mode: 0o600 });
    this.size += bytes;
  }

  /** `x.log` becomes `x.log.1`, `x.log.1` becomes `x.log.2`, and the oldest is dropped. */
  private rotate(): void {
    rmSync(`${this.file}.${this.kept - 1}`, { force: true });
    for (let i = this.kept - 2; i >= 1; i--) {
      if (existsSync(`${this.file}.${i}`)) renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`);
    }
    renameSync(this.file, `${this.file}.1`);
  }
}

export function createLogger(options: LoggerOptions): Logger {
  const clock = options.clock ?? (() => new Date());
  const maxBytes = options.maxFileBytes ?? LOG_FILE_BYTES;
  const kept = options.filesKept ?? LOG_FILES_KEPT;
  const series = new Map<string, Series>();
  const redactText = options.redactText ?? ((t: string) => t);
  const clean = (text: string): string => scrubKnownShapes(redactText(text));

  const seriesFor = (file: string): Series => {
    let s = series.get(file);
    if (!s) {
      s = new Series(file, maxBytes, kept);
      series.set(file, s);
    }
    return s;
  };

  const cleanData = (data: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      if (SENSITIVE_KEY.test(key)) out[key] = "[redacted]";
      else if (typeof value === "string") out[key] = clean(value);
      else if (value instanceof Error) out[key] = clean(value.message);
      else if (value && typeof value === "object") out[key] = JSON.parse(clean(JSON.stringify(value)));
      else out[key] = value;
    }
    return out;
  };

  const write = (component: string, level: LogLevel, message: string, ctx: LogContext | undefined) => {
    if (RANK[level] < RANK[options.level]) return;
    const { space, job, ...rest } = ctx ?? {};
    const line: LogLine = {
      time: clock().toISOString(),
      level,
      component,
      message: clean(message),
      ...(space ? { space } : {}),
      ...(job ? { job } : {}),
      ...(Object.keys(rest).length ? { data: cleanData(rest) } : {}),
    };
    const text = `${JSON.stringify(line)}\n`;
    try {
      seriesFor(join(options.dir, `${safeName(component)}.log`)).append(text);
    } catch {
      // A full or read-only disk must not take the server down with it; the Health page reports the disk.
    }
    if (options.stdout) process.stdout.write(text);
  };

  const make = (component: string): Logger => ({
    debug: (m, c) => write(component, "debug", m, c),
    info: (m, c) => write(component, "info", m, c),
    warn: (m, c) => write(component, "warn", m, c),
    error: (m, c) => write(component, "error", m, c),
    child: (name) => make(name),
    console(spaceId, text) {
      const line: LogLine = {
        time: clock().toISOString(),
        level: "info",
        component: "vm-console",
        message: clean(text.replace(/\r?\n$/, "")),
        space: spaceId,
      };
      try {
        seriesFor(join(options.dir, "spaces", safeName(spaceId), "vm-console.log")).append(
          `${JSON.stringify(line)}\n`,
        );
      } catch {
        // See above.
      }
    },
  });
  return make("server");
}

// -- reading ------------------------------------------------------------------------------

export interface LogQuery {
  dir: string;
  /** Only this component. */
  component?: string | undefined;
  /** Only lines about this space: its own VM console files and lines from other components that name it. */
  space?: string | undefined;
  /** This level or more serious. */
  level?: LogLevel | undefined;
  /** ISO time; older lines are left out. */
  since?: string | undefined;
  limit: number;
}

/** The series files of a component, newest first: `x.log`, `x.log.1`, ... */
function filesNewestFirst(dir: string, base: string): string[] {
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter(
    (n) => n === base || new RegExp(`^${base.replace(/\./g, "\\.")}\\.\\d+$`).test(n),
  );
  const order = (n: string): number => (n === base ? 0 : Number(n.slice(base.length + 1)));
  return names.sort((a, b) => order(a) - order(b)).map((n) => join(dir, n));
}

function parse(text: string): LogLine | undefined {
  try {
    const v = JSON.parse(text) as LogLine;
    return v && typeof v.time === "string" && LOG_LEVELS.includes(v.level) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Component names that have log files here, for the filter on the Health page. */
export function logComponents(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const names = new Set<string>();
  for (const n of readdirSync(dir)) {
    const m = /^(.+)\.log(\.\d+)?$/.exec(n);
    if (m?.[1]) names.add(m[1]);
  }
  if (existsSync(join(dir, "spaces"))) names.add("vm-console");
  return [...names].sort();
}

/** The newest `limit` matching lines, oldest first. */
export function readLogs(query: LogQuery): LogLine[] {
  const min = RANK[query.level ?? "debug"];
  const dirs: { dir: string; bases: string[] }[] = [];
  const mainBases = logComponents(query.dir)
    .filter((c) => c !== "vm-console")
    .filter((c) => !query.component || safeName(query.component) === c);
  dirs.push({ dir: query.dir, bases: mainBases.map((c) => `${c}.log`) });
  if (!query.component || safeName(query.component) === "vm-console") {
    const spacesDir = join(query.dir, "spaces");
    if (existsSync(spacesDir)) {
      for (const id of readdirSync(spacesDir)) {
        if (query.space && id !== safeName(query.space)) continue;
        dirs.push({ dir: join(spacesDir, id), bases: ["vm-console.log"] });
      }
    }
  }
  const collected: LogLine[] = [];
  for (const { dir, bases } of dirs) {
    for (const base of bases) {
      const mine: LogLine[] = [];
      for (const file of filesNewestFirst(dir, base)) {
        const lines = readFileSync(file, "utf8").split("\n");
        const batch: LogLine[] = [];
        for (const raw of lines) {
          if (!raw) continue;
          const line = parse(raw);
          if (!line || RANK[line.level] < min) continue;
          if (query.since && line.time < query.since) continue;
          if (query.space && line.space !== query.space) continue;
          batch.push(line);
        }
        mine.unshift(...batch);
        if (mine.length >= query.limit) break;
      }
      collected.push(...mine.slice(-query.limit));
    }
  }
  collected.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  return collected.slice(-query.limit);
}
