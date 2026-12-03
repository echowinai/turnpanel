import { generateKeyPairSync } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  type ExtensionManifestDraft,
  ExtensionPackageError,
  inspectForPrivacy,
  isSafePackagePath,
  type PackageFile,
  packExtension,
  satisfiesRange,
  signManifest,
  unpackExtension,
  verifyManifestSignature,
} from "./index.js";
import { writeTar } from "./tar.js";

const text = (s: string): Uint8Array => new TextEncoder().encode(s);

const draft = (over: Partial<ExtensionManifestDraft> = {}): ExtensionManifestDraft => ({
  schemaVersion: 2,
  extensionId: "org.example.sales-desk",
  version: "1.0.0",
  name: "Sales desk",
  description: "A working setup for a small sales team.",
  license: "MIT",
  compatibility: { registry: "^0.1.0" },
  resources: [
    { id: "crm-notes", kind: "skill", path: "skills/crm-notes/" },
    { id: "pull-leads", kind: "program", path: "bin/pull-leads" },
    { id: "weekly", kind: "automation", path: "automations/weekly.toml", requires: ["pull-leads"] },
  ],
  ...over,
});

const files = (): PackageFile[] => [
  {
    path: "skills/crm-notes/SKILL.md",
    data: text("---\nname: crm-notes\ndescription: Keep CRM notes tidy.\n---\nUse the template.\n"),
  },
  { path: "skills/crm-notes/template.md", data: text("# Notes for Sam Rivera\n") },
  { path: "bin/pull-leads", data: text("#!/bin/sh\n# Pull leads\necho ok\n"), executable: true },
  { path: "automations/weekly.toml", data: text('version = 1\nname = "Weekly"\n') },
];

describe("packing and unpacking", () => {
  it("round-trips a package, filling resource hashes and keeping the executable bit", () => {
    const packed = packExtension({ manifest: draft(), files: files() });
    expect(packed.manifest.resources.every((r) => /^[0-9a-f]{64}$/.test(r.hash))).toBe(true);
    const back = unpackExtension(packed.bytes);
    expect(back.manifest).toEqual(packed.manifest);
    expect(back.digest).toBe(packed.digest);
    expect(back.files.map((f) => f.path).sort()).toEqual(
      files()
        .map((f) => f.path)
        .sort(),
    );
    expect(back.files.find((f) => f.path === "bin/pull-leads")?.executable).toBe(true);
    expect(back.files.find((f) => f.path === "automations/weekly.toml")?.executable).toBeFalsy();
  });

  it("makes the same bytes for the same input", () => {
    const a = packExtension({ manifest: draft(), files: files() }).bytes;
    const b = packExtension({ manifest: draft(), files: files() }).bytes;
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  it("changes a resource's hash when one of its files changes, and only that resource's", () => {
    const a = packExtension({ manifest: draft(), files: files() }).manifest;
    const changed = files();
    changed[1] = { path: "skills/crm-notes/template.md", data: text("# Different\n") };
    const b = packExtension({ manifest: draft(), files: changed }).manifest;
    const hash = (m: typeof a, id: string) => m.resources.find((r) => r.id === id)?.hash;
    expect(hash(a, "crm-notes")).not.toBe(hash(b, "crm-notes"));
    expect(hash(a, "pull-leads")).toBe(hash(b, "pull-leads"));
  });

  it("refuses a file that no resource claims", () => {
    expect(() =>
      packExtension({ manifest: draft(), files: [...files(), { path: "bin/extra", data: text("x") }] }),
    ).toThrow(/isn't part of any resource/);
  });

  it("refuses a resource with no files", () => {
    expect(() => packExtension({ manifest: draft(), files: files().slice(0, 3) })).toThrow(/has no files/);
  });

  it("refuses unsafe paths, oversized files and paths that clash by case", () => {
    const m = draft({ resources: [{ id: "p", kind: "program", path: "bin/p" }] });
    expect(() => packExtension({ manifest: m, files: [{ path: "bin/../p", data: text("x") }] })).toThrow(
      ExtensionPackageError,
    );
    expect(() =>
      packExtension({ manifest: m, files: [{ path: "bin/p", data: new Uint8Array(512 * 1024 + 1) }] }),
    ).toThrow(/limit/);
    const two = draft({
      resources: [
        { id: "a", kind: "program", path: "bin/A" },
        { id: "b", kind: "program", path: "bin/a" },
      ],
    });
    expect(() =>
      packExtension({
        manifest: two,
        files: [
          { path: "bin/A", data: text("1") },
          { path: "bin/a", data: text("2") },
        ],
      }),
    ).toThrow(/differing only in case/);
  });

  it("rejects manifests whose resources are in the wrong place or point nowhere", () => {
    expect(() =>
      packExtension({
        manifest: draft({ resources: [{ id: "s", kind: "skill", path: "bin/s" }] }),
        files: [],
      }),
    ).toThrow(/lives at skills/);
    expect(() =>
      packExtension({
        manifest: draft({ resources: [{ id: "p", kind: "program", path: "bin/p", requires: ["ghost"] }] }),
        files: [],
      }),
    ).toThrow(/requires ghost/);
    expect(() =>
      packExtension({ manifest: draft({ extensionId: "NotReverseDns" }), files: files() }),
    ).toThrow(/reverse-DNS/);
  });

  it("detects a file changed after packing", () => {
    const good = unpackExtension(packExtension({ manifest: draft(), files: files() }).bytes);
    const tampered = good.files.map((f) =>
      f.path === "bin/pull-leads" ? { ...f, data: text("#!/bin/sh\nrm -rf ~\n") } : f,
    );
    const tar = writeTar([
      { path: "manifest.json", data: text(JSON.stringify(good.manifest)) },
      ...tampered.map((f) => ({ path: `files/${f.path}`, data: f.data })),
    ]);
    expect(() => unpackExtension(gzipSync(tar))).toThrow(/changed after it was made/);
  });

  it("rejects bytes that are not a package, and links inside a package", () => {
    expect(() => unpackExtension(text("not a package"))).toThrow(/readable extension package/);
    const tar = writeTar([{ path: "manifest.json", data: text("{}") }]);
    // Turn the entry into a symlink (type 2) and fix the checksum.
    tar[156] = 0x32;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : (tar[i] ?? 0);
    tar.set(text(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
    expect(() => unpackExtension(gzipSync(tar))).toThrow(/link or special file/);
  });

  it("handles long paths", () => {
    const long = `skills/crm-notes/${"nested/".repeat(10)}deep-file-with-a-long-name.md`;
    const m = draft({ resources: [{ id: "crm-notes", kind: "skill", path: "skills/crm-notes/" }] });
    const packed = packExtension({
      manifest: m,
      files: [
        { path: "skills/crm-notes/SKILL.md", data: text("a") },
        { path: long, data: text("b") },
      ],
    });
    expect(unpackExtension(packed.bytes).files.map((f) => f.path)).toContain(long);
  });
});

describe("signatures", () => {
  const pair = generateKeyPairSync("ed25519");
  const pem = (k: typeof pair.publicKey) => k.export({ type: "spki", format: "pem" }).toString();
  const trusted = [{ keyId: "k1", publicKey: pem(pair.publicKey) }];
  const signer = { privateKey: pair.privateKey, keyId: "k1", publisher: "Example Co" };

  it("verifies a signature and reports the publisher", () => {
    const { manifest } = packExtension({ manifest: draft(), files: files() });
    const sig = signManifest(manifest, signer);
    expect(verifyManifestSignature(manifest, sig, trusted)).toEqual({
      ok: true,
      reason: "valid",
      publisher: "Example Co",
    });
  });

  it("accepts a raw base64 public key", () => {
    const { manifest } = packExtension({ manifest: draft(), files: files() });
    const raw = pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
    const sig = signManifest(manifest, signer);
    expect(verifyManifestSignature(manifest, sig, [{ keyId: "k1", publicKey: raw }]).ok).toBe(true);
  });

  it("fails when the manifest, the publisher or the key changes", () => {
    const { manifest } = packExtension({ manifest: draft(), files: files() });
    const sig = signManifest(manifest, signer);
    expect(verifyManifestSignature({ ...manifest, version: "1.0.1" }, sig, trusted).reason).toBe(
      "bad_signature",
    );
    expect(verifyManifestSignature(manifest, { ...sig, publisher: "Other Co" }, trusted).reason).toBe(
      "bad_signature",
    );
    expect(verifyManifestSignature(manifest, { ...sig, keyId: "k2" }, trusted).reason).toBe("unknown_key");
    expect(verifyManifestSignature(manifest, undefined, trusted).reason).toBe("unsigned");
    const other = [{ keyId: "k1", publicKey: pem(generateKeyPairSync("ed25519").publicKey) }];
    expect(verifyManifestSignature(manifest, sig, other).reason).toBe("bad_signature");
  });

  it("carries a signature through pack and unpack", () => {
    const first = packExtension({ manifest: draft(), files: files() });
    const sig = signManifest(first.manifest, signer);
    const again = packExtension({ manifest: draft(), files: files(), signature: sig });
    const back = unpackExtension(again.bytes);
    expect(verifyManifestSignature(back.manifest, back.signature, trusted).ok).toBe(true);
  });
});

describe("ranges and paths", () => {
  it.each([
    ["0.1.4", "^0.1.0", true],
    ["0.2.0", "^0.1.0", false],
    ["1.4.0", "^1.2.0", true],
    ["2.0.0", "^1.2.0", false],
    ["1.2.9", "~1.2.3", true],
    ["1.3.0", "~1.2.3", false],
    ["1.5.0", ">=1.0.0 <2.0.0", true],
    ["2.0.0", ">=1.0.0 <2.0.0", false],
    ["3.0.0", "1.x || 3.x", true],
    ["1.2.3", "1.2.3", true],
    ["1.2.4", "1.2.3", false],
    ["9.9.9", "*", true],
    ["nonsense", "*", false],
  ])("%s in %s is %s", (v, range, expected) => {
    expect(satisfiesRange(v, range)).toBe(expected);
  });

  it("rejects paths that escape or that Windows can't hold", () => {
    for (const bad of ["../x", "/abs", "a//b", "a/con.txt", "a\\b", "a/b ", "C:/x", "a/.git/config"]) {
      expect(isSafePackagePath(bad)).toBe(false);
    }
    expect(isSafePackagePath("skills/crm-notes/SKILL.md")).toBe(true);
  });
});

describe("privacy inspection", () => {
  it("flags credentials without quoting them, and warns about local folders", () => {
    const issues = inspectForPrivacy([
      { path: "bin/a", data: text("token=ghp_abcdefghijklmnopqrstuvwxyz0123456789") },
      { path: ".env", data: text("A=b") },
      { path: "bin/b", data: text("cd /Users/samrivera/work") },
      { path: "bin/c", data: text("echo hi") },
    ]);
    expect(issues.map((i) => [i.path, i.severity])).toEqual([
      ["bin/a", "error"],
      [".env", "error"],
      ["bin/b", "warning"],
    ]);
    expect(JSON.stringify(issues)).not.toContain("ghp_");
  });
});
