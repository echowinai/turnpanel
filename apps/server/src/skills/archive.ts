import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buffer } from "node:stream/consumers";
import { crc32 } from "node:zlib";
import { ApiError } from "@turnpanel/api";
import { fromBufferPromise } from "yauzl";
import { ZipFile } from "yazl";
import type { RevisionAuthor, SkillStore } from "./skill-store.js";

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 200;

export async function exportSkill(
  name: string,
  files: ReadonlyMap<string, { data: Uint8Array; mode?: number }>,
) {
  const zip = new ZipFile();
  const collected = buffer(zip.outputStream);
  for (const [path, file] of files) {
    zip.addBuffer(
      Buffer.from(file.data),
      `${name}/${path}`,
      file.mode === undefined ? {} : { mode: file.mode },
    );
  }
  zip.end();
  return { filename: `${name}.zip`, archive: (await collected).toString("base64") };
}

export async function installArchive(
  store: SkillStore,
  archive: string,
  author: RevisionAuthor,
  name?: string,
) {
  const bytes = Buffer.from(archive, "base64");
  if (bytes.length > MAX_BYTES) throw new ApiError("quota_exceeded", "A skill archive can be up to 8 MiB.");
  const folder = mkdtempSync(join(tmpdir(), "turnpanel-skill-"));
  try {
    await extractArchive(bytes, folder);
    return store.install(folder, author, name);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

async function extractArchive(bytes: Buffer, folder: string) {
  try {
    const zip = await fromBufferPromise(bytes, {
      lazyEntries: true,
      strictFileNames: true,
      validateEntrySizes: true,
    });
    try {
      if (zip.entryCount > MAX_ENTRIES) throw new Error("The archive has too many files.");
      let total = 0;
      for await (const entry of zip.eachEntry()) {
        const path = entry.fileName.replace(/\/$/, "");
        const parts = path.split("/");
        const type = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (parts.some((part) => part.startsWith(".") || !/^[\w -][\w. -]*$/.test(part)))
          throw new Error("The archive contains an invalid or hidden path.");
        if (parts.length > 8 || (type !== 0 && type !== 0o100000 && type !== 0o040000))
          throw new Error("The archive contains a link, a special file, or a deeply nested path.");
        total += entry.uncompressedSize;
        if (total > MAX_BYTES) throw new Error("The unpacked archive exceeds 8 MiB.");
        const dest = join(folder, ...parts);
        if (entry.fileName.endsWith("/")) {
          mkdirSync(dest, { recursive: true });
          continue;
        }
        const data = await buffer(await zip.openReadStreamPromise(entry));
        if (crc32(data) !== entry.crc32) throw new Error(`The archive entry ${path} is damaged.`);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, data, {
          flag: "wx",
          mode: ((entry.externalFileAttributes >>> 16) & 0o111) | 0o600,
        });
      }
    } finally {
      zip.close();
    }
  } catch (error) {
    throw new ApiError(
      "invalid_input",
      error instanceof Error ? error.message : "Couldn't read the ZIP archive.",
    );
  }
}

/** Stage a native copy, then publish it through the same atomic folder copy as a space skill. */
export function copyNativeBundle(
  store: SkillStore,
  text: ReadonlyMap<string, string>,
  assets: ReadonlyMap<string, Uint8Array>,
  options: { name: string; replace: boolean },
  author: RevisionAuthor,
) {
  const folder = mkdtempSync(join(tmpdir(), "turnpanel-skill-copy-"));
  try {
    for (const [path, data] of [...text, ...assets]) {
      const parts = path.split("/");
      if (parts.some((part) => !part || part.startsWith(".") || part.includes("\\")))
        throw new ApiError("invalid_input", "A skill file has an invalid relative path.");
      const file = join(folder, ...parts);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, data, { flag: "wx" });
    }
    store.validateSkillMd(options.name, text.get("SKILL.md") ?? "");
    return store.copyFolder(folder, options.name, options, author);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
