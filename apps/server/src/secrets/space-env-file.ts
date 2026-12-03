import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { shareInSpace } from "../spaces/shared-files.js";

// A deliberately small reader and writer for the one thing `space.env.add` changes: the `apk` list
// under `[packages]` in /space/space.env.toml (base-image.md §4). Everything else in the file,
// including comments and the harness and setup sections, is left exactly as it was.

const SECTION = /^\s*\[([^\]]+)\]\s*$/;

function packagesRange(lines: string[]): { start: number; end: number } | undefined {
  const start = lines.findIndex((l) => SECTION.exec(l)?.[1]?.trim() === "packages");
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

/** The `apk` entries, or an empty list when the file or the key is missing. */
export function readApkPackages(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const range = packagesRange(lines);
  if (!range) return [];
  const body = lines.slice(range.start + 1, range.end).join("\n");
  const match = /^\s*apk\s*=\s*\[([\s\S]*?)\]/m.exec(body);
  if (!match) return [];
  return [...(match[1] ?? "").matchAll(/"([^"\n]*)"/g)].map((m) => m[1] ?? "");
}

/** The file text with the `apk` list replaced. Starts a new file when `text` is empty. */
export function withApkPackages(text: string, packages: string[]): string {
  const entry = `apk = [${packages.map((p) => JSON.stringify(p)).join(", ")}]`;
  if (text.trim() === "") return `version = 1\n\n[packages]\n${entry}\n`;
  const lines = text.split(/\r?\n/);
  const range = packagesRange(lines);
  if (!range) {
    const sep = text.endsWith("\n") ? "" : "\n";
    return `${text}${sep}\n[packages]\n${entry}\n`;
  }
  // Find the existing apk statement (it may span lines) and replace it whole.
  let from = -1;
  let to = -1;
  for (let i = range.start + 1; i < range.end; i++) {
    if (/^\s*apk\s*=/.test(lines[i] ?? "")) {
      from = i;
      to = i;
      let j = i;
      while (j < range.end && !(lines[j] ?? "").includes("]")) j++;
      to = Math.min(j, range.end - 1);
      break;
    }
  }
  if (from < 0) lines.splice(range.start + 1, 0, entry);
  else lines.splice(from, to - from + 1, entry);
  return lines.join("\n");
}

export function readEnvFile(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** Writes beside the file and renames, so tp-guest never reads half a file. */
export function writeEnvFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text);
  shareInSpace(tmp);
  renameSync(tmp, path);
}
