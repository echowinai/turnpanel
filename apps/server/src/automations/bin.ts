import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * The space's `bin` folder: programs agents write once and reuse (proposal 9.20). A program's first
 * comment line is its description, and TurnPanel lists them in the space's context so agents find
 * what exists instead of rewriting it.
 */

export interface BinProgram {
  name: string;
  description: string | null;
  executable: boolean;
}

/** A first line like `#!/usr/bin/env python3` is skipped; the first comment after it describes the program. */
export function describeProgram(text: string): string | null {
  for (const raw of text.split("\n").slice(0, 8)) {
    const line = raw.trim();
    if (!line || line.startsWith("#!")) continue;
    const match = /^(?:#|\/\/|--|;|rem\b)\s?(.*)$/i.exec(line);
    if (!match) return null;
    const description = (match[1] ?? "").trim();
    if (description) return description.slice(0, 200);
  }
  return null;
}

export function listBinPrograms(dir: string): BinProgram[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: BinProgram[] = [];
  for (const name of names.sort()) {
    if (name.startsWith(".")) continue;
    try {
      const path = join(dir, name);
      const info = statSync(path);
      if (!info.isFile()) continue;
      // Only the head: a program can be a large binary.
      const head = readFileSync(path).subarray(0, 2048).toString("utf8");
      out.push({ name, description: describeProgram(head), executable: (info.mode & 0o111) !== 0 });
    } catch {
      // A file that vanished or can't be read isn't listed.
    }
  }
  return out;
}
