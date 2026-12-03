import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cannotRotate, nodeKeyStoreFor } from "./node-key-store.js";

const noRun = async () => ({ code: 1, stdout: "" });

describe("the node key store", () => {
  it("stages a new key beside the key file, then replaces the key and removes the staged copy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-keystore-"));
    const file = join(dir, "node.key");
    const old = randomBytes(32);
    writeFileSync(file, `${old.toString("base64")}\n`, { mode: 0o600 });
    const store = nodeKeyStoreFor({
      source: "key-file",
      keyFile: file,
      credentialsDir: undefined,
      platform: process.platform,
      run: noRun,
    });
    expect(store).toBeDefined();
    expect(await store?.pending()).toBeUndefined();

    const next = randomBytes(32);
    await store?.stage(next);
    expect((await store?.pending())?.equals(next)).toBe(true);
    // The old key is still the key until the work is done.
    expect(Buffer.from(readFileSync(file, "utf8").trim(), "base64").equals(old)).toBe(true);
    if (process.platform !== "win32") expect(statSync(`${file}.next`).mode & 0o777).toBe(0o600);

    await store?.promote(next);
    expect(Buffer.from(readFileSync(file, "utf8").trim(), "base64").equals(next)).toBe(true);
    expect(existsSync(`${file}.next`)).toBe(false);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("says why a systemd credential can't be rotated from here", () => {
    expect(
      nodeKeyStoreFor({
        source: "credentials-directory",
        keyFile: undefined,
        credentialsDir: "/run/creds",
        platform: "linux",
        run: noRun,
      }),
    ).toBeUndefined();
    expect(cannotRotate("credentials-directory")).toContain("systemd credential");
  });
});
