import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadOrCreateNodeIdentity } from "../nodes/node-identity.js";
import { Database } from "../storage/database.js";
import { prepareDesktopStorage } from "./desktop-storage.js";
import { loadNodeSecretKey, type Run } from "./node-key.js";
import { runProgram } from "./run-program.js";
import { loadOrCreateWorkspaceDataKey } from "./workspace-key.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function setup() {
  const root = mkdtempSync(join(tmpdir(), "tp-desktop-storage-"));
  roots.push(root);
  const dataDir = join(root, "config", "data");
  mkdirSync(dataDir, { recursive: true });
  const logs: string[] = [];
  return {
    root,
    dataDir,
    configDir: join(root, "config"),
    platform: process.platform,
    run: runProgram,
    log: (text: string) => logs.push(text),
    logs,
  };
}
function organization(dataDir: string, key: Buffer) {
  const node = loadOrCreateNodeIdentity(dataDir);
  const db = Database.open(join(dataDir, "cluster.db"), { kind: "cluster" });
  // Key selection needs only the wrapped key and local identity; don't construct an entire server.
  db.run("pragma foreign_keys = off");
  const dataKey = loadOrCreateWorkspaceDataKey(db, node.id, key);
  db.close();
  return { node, dataKey };
}

describe("desktop storage preparation", () => {
  it.each([false, true])("creates and reuses private storage with agents leftovers=%s", async (leftovers) => {
    const opts = setup();
    if (leftovers) mkdirSync(join(opts.root, ".turnpanel", "agents"), { recursive: true });
    const path = await prepareDesktopStorage(opts);
    const first = readFileSync(path);
    expect(path).toBe(join(opts.configDir, "keys", "secret.key"));
    expect(await prepareDesktopStorage(opts)).toBe(path);
    expect(readFileSync(path)).toEqual(first);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("remembers the workaround key after its environment override is removed", async () => {
    const opts = setup();
    const own = await prepareDesktopStorage(opts);
    const originalOwn = readFileSync(own);
    const manual = join(opts.root, "manual.key");
    const key = Buffer.alloc(32, 19);
    writeFileSync(manual, key.toString("base64"), { mode: 0o600 });
    const { node, dataKey } = organization(opts.dataDir, key);
    expect(await prepareDesktopStorage({ ...opts, preferredKeyFile: manual })).toBe(manual);
    expect(await prepareDesktopStorage(opts)).toBe(manual);
    // A stale environment override is rejected in favour of the key that opens the organization.
    expect(await prepareDesktopStorage({ ...opts, preferredKeyFile: own })).toBe(manual);
    expect(readFileSync(own)).toEqual(originalOwn);
    const db = Database.open(join(opts.dataDir, "cluster.db"), { kind: "cluster" });
    expect(loadOrCreateWorkspaceDataKey(db, node.id, key)).toEqual(dataKey);
    db.close();
    expect(opts.logs.join("\n")).toContain("does not decrypt");
  });

  it("discovers the documented Windows workaround after the override was cleared", async () => {
    const opts = setup();
    const key = Buffer.alloc(32, 43);
    organization(opts.dataDir, key);
    const manual = join(dirname(opts.configDir), "TurnPanel-keys", "secret.key");
    mkdirSync(dirname(manual), { recursive: true });
    writeFileSync(manual, key.toString("base64"), { mode: 0o600 });
    const run: Run = async () => {
      throw new Error("OS key source must not be needed");
    };
    expect(await prepareDesktopStorage({ ...opts, platform: "win32", run })).toBe(manual);
  });

  it("normalizes a relative explicit key before remembering it", async () => {
    const opts = setup();
    const file = join(opts.root, "relative.key");
    writeFileSync(file, Buffer.alloc(32, 47).toString("base64"), { mode: 0o600 });
    expect(await prepareDesktopStorage({ ...opts, preferredKeyFile: relative(process.cwd(), file) })).toBe(
      file,
    );
  });

  it("writes no key when the Windows private-directory ACL fails", async () => {
    const opts = setup();
    const run: Run = async () => ({ code: 1, stdout: "" });
    await expect(prepareDesktopStorage({ ...opts, platform: "win32", run })).rejects.toThrow(
      /restrict the key directory/,
    );
    expect(existsSync(join(opts.configDir, "keys", "secret.key"))).toBe(false);
  });

  it("preserves the OS key for an existing organization", async () => {
    const opts = setup();
    const key = Buffer.alloc(32, 23);
    organization(opts.dataDir, key);
    const run: Run = async () => ({ code: 0, stdout: key.toString("base64") });
    const file = await prepareDesktopStorage({ ...opts, run });
    expect(Buffer.from(readFileSync(file, "utf8"), "base64")).toEqual(key);
  });

  it("preserves a working OS key without overwriting a conflicting shell key", async () => {
    const opts = setup();
    const own = await prepareDesktopStorage(opts);
    const before = readFileSync(own);
    const key = Buffer.alloc(32, 41);
    organization(opts.dataDir, key);
    const run: Run = async () => ({ code: 0, stdout: key.toString("base64") });
    const selected = await prepareDesktopStorage({ ...opts, run });
    expect(selected).toBe(join(opts.configDir, "keys", "os-secret.key"));
    expect(readFileSync(own)).toEqual(before);
    expect(await prepareDesktopStorage(opts)).toBe(selected);
  });

  it("keeps data and keys when no candidate decrypts the organization", async () => {
    const opts = setup();
    organization(opts.dataDir, Buffer.alloc(32, 29));
    const run: Run = async () => ({ code: 0, stdout: Buffer.alloc(32, 31).toString("base64") });
    await expect(prepareDesktopStorage({ ...opts, run })).rejects.toThrow(/None of the configured keys/);
    expect(existsSync(join(opts.configDir, "keys", "secret.key"))).toBe(false);
  });

  it("names the data folder and every source it checked when none decrypts", async () => {
    const opts = setup();
    organization(opts.dataDir, Buffer.alloc(32, 29));
    const stale = join(opts.configDir, "keys", "os-secret.key");
    mkdirSync(dirname(stale), { recursive: true });
    writeFileSync(stale, Buffer.alloc(32, 53).toString("base64"), { mode: 0o600 });
    const run: Run = async () => ({ code: 1, stdout: "" });
    const failure = prepareDesktopStorage({ ...opts, platform: "win32", run });
    await expect(failure).rejects.toThrow(opts.dataDir);
    await expect(failure).rejects.toThrow(`${stale} (a different key)`);
    await expect(failure).rejects.toThrow(/the Windows DPAPI key \(Could not open/);
  });

  it.each(["os-secret.key", "data-keys"])("finds a lost selection's key in %s", async (where) => {
    const opts = setup();
    const key = Buffer.alloc(32, 59);
    organization(opts.dataDir, key);
    const file =
      where === "data-keys"
        ? resolve(`${opts.dataDir}-keys/secret.key`)
        : join(opts.configDir, "keys", where);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, key.toString("base64"), { mode: 0o600 });
    const run: Run = async () => {
      throw new Error("OS key source must not be needed");
    };
    expect(await prepareDesktopStorage({ ...opts, run })).toBe(file);
  });

  it("refuses a key directory inside data before writing a key", async () => {
    const opts = setup();
    await expect(prepareDesktopStorage({ ...opts, configDir: opts.dataDir })).rejects.toThrow(
      /inside the data folder/,
    );
    expect(existsSync(join(opts.dataDir, "keys", "secret.key"))).toBe(false);
  });

  it("does not replace an existing organization's unavailable Linux keyring with a random key", async () => {
    const opts = setup();
    organization(opts.dataDir, Buffer.alloc(32, 37));
    const run: Run = async () => {
      throw new Error("ENOENT");
    };
    await expect(loadNodeSecretKey({ ...opts, platform: "linux", run })).rejects.toThrow(
      /secret-tool is not installed/,
    );
    expect(existsSync(`${opts.dataDir}-keys/secret.key`)).toBe(false);
  });
});
