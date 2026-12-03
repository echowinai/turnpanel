import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeZip } from "./testing-zip.js";
import { unzip } from "./unzip.js";

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "tp-unzip-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function archive(dir: string, entries: Parameters<typeof makeZip>[0]): string {
  const path = join(dir, "a.zip");
  writeFileSync(path, makeZip(entries));
  return path;
}

describe("unzip", () => {
  it("unpacks folders, deflated and stored files, empty files and modes", async () => {
    const dir = scratch();
    const zip = archive(dir, [
      { name: "chrome-linux64/", data: "" },
      { name: "chrome-linux64/chrome", data: "#!/bin/sh\necho garden\n".repeat(50), mode: 0o755 },
      { name: "chrome-linux64/locales/en-GB.pak", data: "plants", store: true },
      { name: "chrome-linux64/empty", data: "" },
    ]);
    const out = join(dir, "out");
    await unzip(zip, out);
    expect(readFileSync(join(out, "chrome-linux64", "chrome"), "utf8")).toContain("echo garden");
    expect(readFileSync(join(out, "chrome-linux64", "locales", "en-GB.pak"), "utf8")).toBe("plants");
    expect(readFileSync(join(out, "chrome-linux64", "empty"), "utf8")).toBe("");
    if (process.platform !== "win32")
      expect(statSync(join(out, "chrome-linux64", "chrome")).mode & 0o777).toBe(0o755);
  });

  it.skipIf(process.platform === "win32")("keeps an app bundle's symbolic links", async () => {
    const dir = scratch();
    const zip = archive(dir, [
      { name: "App.framework/Versions/A/Resources/info.txt", data: "seeds" },
      { name: "App.framework/Versions/Current", link: "A" },
      { name: "App.framework/Resources", link: "Versions/Current/Resources" },
    ]);
    const out = join(dir, "out");
    await unzip(zip, out);
    expect(readlinkSync(join(out, "App.framework", "Versions", "Current"))).toBe("A");
    expect(readFileSync(join(out, "App.framework", "Resources", "info.txt"), "utf8")).toBe("seeds");
  });

  it("refuses names and links that point outside the folder", async () => {
    const dir = scratch();
    await expect(
      unzip(archive(dir, [{ name: "../escape.txt", data: "x" }]), join(dir, "out")),
    ).rejects.toThrow(/outside/);
    expect(existsSync(join(dir, "escape.txt"))).toBe(false);
    const linkDir = scratch();
    await expect(
      unzip(archive(linkDir, [{ name: "evil", link: "../../etc" }]), join(linkDir, "out")),
    ).rejects.toThrow(/outside/);
  });

  it("notices a damaged entry", async () => {
    const dir = scratch();
    const bytes = makeZip([{ name: "a.txt", data: "abcdefgh", store: true }]);
    bytes[30 + "a.txt".length] = "z".charCodeAt(0); // first byte of the stored data
    const zip = join(dir, "broken.zip");
    writeFileSync(zip, bytes);
    await expect(unzip(zip, join(dir, "out"))).rejects.toThrow(/damaged/);
    await expect(unzip(join(dir, "missing.zip"), join(dir, "out"))).rejects.toThrow();
    writeFileSync(join(dir, "not.zip"), "plain text");
    await expect(unzip(join(dir, "not.zip"), join(dir, "out"))).rejects.toThrow(/isn't a zip/);
  });
});
