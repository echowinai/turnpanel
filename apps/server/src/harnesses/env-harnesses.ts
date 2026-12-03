import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { shareInSpace } from "../spaces/shared-files.js";

// The `[harnesses]` table of a space's environment file (base-image.md §4):
//
//   [harnesses]
//   claude-code = "2.1.310"
//
// A deliberately small reader and writer, like the one for `[packages]` in secrets/: everything else in
// the file, including comments and the other sections, is left exactly as it was.

const SECTION = /^\s*\[([^\]]+)\]\s*$/;
const BARE_KEY = /^[A-Za-z0-9_-]+$/;
const key = (id: string) => (BARE_KEY.test(id) ? id : JSON.stringify(id));

function range(lines: string[]): { start: number; end: number } | undefined {
  const start = lines.findIndex((l) => SECTION.exec(l)?.[1]?.trim() === "harnesses");
  if (start < 0) return undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (SECTION.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  return { start, end };
}

const ENTRY = /^\s*("([^"]+)"|[A-Za-z0-9_-]+)\s*=\s*"([^"]*)"\s*(#.*)?$/;

/** The harness pins in the file: id to version. */
export function readHarnessPins(text: string): Map<string, string> {
  const lines = text.split(/\r?\n/);
  const r = range(lines);
  const pins = new Map<string, string>();
  if (!r) return pins;
  for (const line of lines.slice(r.start + 1, r.end)) {
    const m = ENTRY.exec(line);
    if (m) pins.set(m[2] ?? (m[1] as string), m[3] ?? "");
  }
  return pins;
}

/** The file text with one harness's pin set, replacing an existing line or adding one. Starts a new file when `text` is empty. */
export function withHarnessPin(text: string, id: string, version: string): string {
  const entry = `${key(id)} = ${JSON.stringify(version)}`;
  if (text.trim() === "") return `version = 1\n\n[harnesses]\n${entry}\n`;
  const lines = text.split(/\r?\n/);
  const r = range(lines);
  if (!r) {
    const sep = text.endsWith("\n") ? "" : "\n";
    return `${text}${sep}\n[harnesses]\n${entry}\n`;
  }
  for (let i = r.start + 1; i < r.end; i++) {
    const m = ENTRY.exec(lines[i] ?? "");
    if (m && (m[2] ?? m[1]) === id) {
      lines[i] = entry;
      return lines.join("\n");
    }
  }
  // After the last entry, before any blank lines that separate the next section.
  let at = r.end;
  while (at > r.start + 1 && (lines[at - 1] ?? "").trim() === "") at--;
  lines.splice(at, 0, entry);
  return lines.join("\n");
}

/** The file text without one harness's pin. The table stays, even when empty, so a later install finds it. */
export function withoutHarnessPin(text: string, id: string): string {
  const lines = text.split(/\r?\n/);
  const r = range(lines);
  if (!r) return text;
  const kept = lines.filter((line, i) => {
    if (i <= r.start || i >= r.end) return true;
    const m = ENTRY.exec(line);
    return !(m && (m[2] ?? m[1]) === id);
  });
  return kept.join("\n");
}

export function readEnvText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

/** Writes the file whole through a temporary file, so the VM never reads half of it. */
export function writeEnvText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, "utf8");
  shareInSpace(tmp);
  renameSync(tmp, path);
}
