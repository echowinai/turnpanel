import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Where files with secrets go (memory-and-skills.md §2). Jobs can't read /space/.system. */
export function quarantineDir(spaceFolder: string): string {
  return join(spaceFolder, ".system", "quarantine");
}

/** Moves a file out of the space's shared folders. Returns the new path. */
export function quarantineFile(spaceFolder: string, from: string, label: string): string {
  const dir = quarantineDir(spaceFolder);
  mkdirSync(dir, { recursive: true });
  const to = join(dir, `${Date.now()}-${label.replace(/[^\w.-]+/g, "_")}`);
  renameSync(from, to);
  return to;
}

/** For content that never reached a shared folder in the first place. */
export function quarantineText(spaceFolder: string, text: string, label: string): string {
  const dir = quarantineDir(spaceFolder);
  mkdirSync(dir, { recursive: true });
  const to = join(dir, `${Date.now()}-${label.replace(/[^\w.-]+/g, "_")}`);
  writeFileSync(to, text);
  return to;
}
