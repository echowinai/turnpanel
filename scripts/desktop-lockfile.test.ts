import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Crates in the desktop shell's lockfile that must stay at or above a fixed release, and why.
const FLOORS: Record<string, { min: string; why: string }> = {
  // tauri-plugin-updater unpacks Windows .zip updates with ZipArchive::extract. 9.0.5 fixes the
  // header differential (GHSA-m665-v7pm-7grj); 9.0.0 caps symlink targets before allocating
  // their declared size (GHSA-q7v9-x93c-xqv3) and authenticates AES entries that end early
  // (GHSA-8hxf-qr8p-62x4).
  zip: { min: "9.0.5", why: "GHSA-m665-v7pm-7grj, GHSA-q7v9-x93c-xqv3, GHSA-8hxf-qr8p-62x4" },
};

// Crates whose optional features must stay off, because the code they compile in is the attack surface.
const NO_DEPENDENCIES: Record<string, { deps: string[]; why: string }> = {
  // Without aes-crypto, zip has no AesReader, so AE-x entries are refused instead of half-authenticated.
  zip: { deps: ["aes", "hmac", "pbkdf2", "sha1"], why: "GHSA-8hxf-qr8p-62x4" },
};

// glib below 0.20 has an unsound VariantStrIter (GHSA-wrw7-89jp-8q8g): Variant::array_iter_str
// yields strings read through a pointer the compiler may assume is still NULL, which crashes.
// The shell can't take 0.20, because gtk 0.18 and webkit2gtk 2.0 (via tauri, wry and tao on
// Linux) pin glib to 0.18. The iterator is unreachable instead: none of these crates calls
// array_iter_str or VariantStrIter (checked in their locked sources from crates.io), and the
// shell's own code doesn't either. A new glib dependent needs the same check before it is
// added here.
const VARIANT_STR_ITER_FIXED = "0.20.0";
const AUDITED_GLIB_DEPENDENTS = [
  "atk",
  "cairo-rs",
  "gdk",
  "gdk-pixbuf",
  "gdkx11",
  "gio",
  "gtk",
  "javascriptcore-rs",
  "libappindicator",
  "pango",
  "soup3",
  "webkit2gtk",
];

function rustSources(dir: URL): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".rs"))
    .map((f) => readFileSync(new URL(f, dir), "utf8"));
}

function lockedVersions(lock: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const block of lock.split("[[package]]")) {
    const name = /^name = "([^"]+)"$/m.exec(block)?.[1];
    const version = /^version = "([^"]+)"$/m.exec(block)?.[1];
    if (name && version) found.set(name, [...(found.get(name) ?? []), version]);
  }
  return found;
}

// Each locked package's direct dependency names, without the version a duplicate crate gets.
function lockedDependencies(lock: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const block of lock.split("[[package]]")) {
    const name = /^name = "([^"]+)"$/m.exec(block)?.[1];
    const list = /^dependencies = \[([^\]]*)\]/m.exec(block)?.[1] ?? "";
    const deps = [...list.matchAll(/"([^" ]+)[^"]*"/g)].map((m) => m[1]);
    if (name) found.set(name, [...(found.get(name) ?? []), ...deps]);
  }
  return found;
}

function atLeast(version: string, min: string): boolean {
  const a = version.split(/[.+-]/).slice(0, 3).map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

describe("desktop shell lockfile", () => {
  const lock = readFileSync(new URL("../apps/desktop/src-tauri/Cargo.lock", import.meta.url), "utf8");
  const locked = lockedVersions(lock);
  const dependencies = lockedDependencies(lock);
  const unsoundGlib = (locked.get("glib") ?? []).some((v) => !atLeast(v, VARIANT_STR_ITER_FIXED));

  for (const [name, { min, why }] of Object.entries(FLOORS)) {
    it(`locks ${name} at ${min} or later (${why})`, () => {
      const versions = locked.get(name) ?? [];
      expect(versions.length).toBeGreaterThan(0);
      for (const v of versions) expect(atLeast(v, min), `${name} ${v} is below ${min}`).toBe(true);
    });
  }

  for (const [name, { deps, why }] of Object.entries(NO_DEPENDENCIES)) {
    it(`builds ${name} without ${deps.join(", ")} (${why})`, () => {
      expect(locked.has(name)).toBe(true);
      const present = dependencies.get(name) ?? [];
      for (const dep of deps) expect(present, `${name} depends on ${dep}`).not.toContain(dep);
    });
  }

  describe("glib VariantStrIter (GHSA-wrw7-89jp-8q8g)", () => {
    it.runIf(unsoundGlib)("only audited crates depend on glib below 0.20", () => {
      const dependents = [...dependencies].filter(([, deps]) => deps.includes("glib")).map(([name]) => name);
      expect(dependents.sort()).toEqual(AUDITED_GLIB_DEPENDENTS);
    });

    it.runIf(unsoundGlib)("the shell never iterates a string array variant", () => {
      const sources = rustSources(new URL("../apps/desktop/src-tauri/src/", import.meta.url));
      expect(sources.length).toBeGreaterThan(0);
      for (const source of sources) expect(source).not.toMatch(/array_iter_str|VariantStrIter/);
    });
  });

  it("reads dependency names without their versions", () => {
    const deps = lockedDependencies(
      '[[package]]\nname = "zip"\nversion = "9.3.0"\ndependencies = [\n "aes",\n "getrandom 0.4.3",\n]\n',
    );
    expect(deps.get("zip")).toEqual(["aes", "getrandom"]);
  });

  it("compares versions numerically", () => {
    expect(atLeast("4.6.1", "9.0.5")).toBe(false);
    expect(atLeast("9.0.4", "9.0.5")).toBe(false);
    expect(atLeast("9.0.5", "9.0.5")).toBe(true);
    expect(atLeast("10.0.0", "9.0.5")).toBe(true);
  });
});
