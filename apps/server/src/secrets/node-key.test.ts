import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadNodeSecretKey, type Run } from "./node-key.js";

const posix = process.platform !== "win32";
const keyText = Buffer.alloc(32, 7).toString("base64");

function setup() {
  const root = mkdtempSync(join(tmpdir(), "tp-key-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  return { root, dataDir };
}

function writeKey(path: string, mode = 0o600, text = keyText) {
  writeFileSync(path, `${text}\n`);
  chmodSync(path, mode);
}

/** A fake keychain: records calls and stores what is added. */
function fakeKeychain(initial?: string) {
  const calls: string[][] = [];
  let stored = initial;
  const run: Run = async (cmd, args, input) => {
    calls.push([cmd, ...args]);
    if (args[0] === "find-generic-password" || args[0] === "lookup") {
      return stored ? { code: 0, stdout: `${stored}\n` } : { code: 44, stdout: "" };
    }
    if (args[0] === "add-generic-password") stored = args[args.indexOf("-w") + 1];
    if (args[0] === "store") stored = input;
    return { code: 0, stdout: "" };
  };
  return { run, calls, stored: () => stored };
}

const noRun: Run = async () => {
  throw new Error("must not run");
};

describe("loadNodeSecretKey", () => {
  it.runIf(posix)("reads an explicit key file first", async () => {
    const { root, dataDir } = setup();
    const file = join(root, "key");
    writeKey(file);
    const cred = join(root, "cred");
    mkdirSync(cred);
    writeKey(join(cred, "turnpanel-secret-key"), 0o600, Buffer.alloc(32, 9).toString("base64"));
    const got = await loadNodeSecretKey({
      keyFile: file,
      credentialsDir: cred,
      dataDir,
      platform: "linux",
      run: noRun,
    });
    expect(got.source).toBe("key-file");
    expect(got.key.equals(Buffer.alloc(32, 7))).toBe(true);
  });

  it.runIf(posix)("then the credentials directory", async () => {
    const { root, dataDir } = setup();
    const cred = join(root, "cred");
    mkdirSync(cred);
    writeKey(join(cred, "turnpanel-secret-key"), 0o400);
    const got = await loadNodeSecretKey({ credentialsDir: cred, dataDir, platform: "linux", run: noRun });
    expect(got.source).toBe("credentials-directory");
    expect(got.key).toHaveLength(32);
  });

  it.runIf(posix)(
    "accepts systemd's 0440 copy of the credential, but not one every user may read",
    async () => {
      const { root, dataDir } = setup();
      const cred = join(root, "cred");
      mkdirSync(cred);
      const file = join(cred, "turnpanel-secret-key");
      writeKey(file, 0o440);
      const got = await loadNodeSecretKey({ credentialsDir: cred, dataDir, platform: "linux", run: noRun });
      expect(got.source).toBe("credentials-directory");
      chmodSync(file, 0o444);
      await expect(
        loadNodeSecretKey({ credentialsDir: cred, dataDir, platform: "linux", run: noRun }),
      ).rejects.toThrow(/every user on this machine/);
    },
  );

  it.runIf(posix)("refuses a key file inside the data folder, including through a link", async () => {
    const { root, dataDir } = setup();
    const inside = join(dataDir, "key");
    writeKey(inside);
    await expect(
      loadNodeSecretKey({ keyFile: inside, dataDir, platform: "linux", run: noRun }),
    ).rejects.toThrow(/inside the data folder/);
    const link = join(root, "link");
    symlinkSync(dataDir, link);
    await expect(
      loadNodeSecretKey({ keyFile: join(link, "key"), dataDir, platform: "linux", run: noRun }),
    ).rejects.toThrow(/inside the data folder/);
  });

  it.runIf(posix)("refuses a key file readable by group or others and says how to fix it", async () => {
    const { root, dataDir } = setup();
    const file = join(root, "key");
    writeKey(file, 0o640);
    await expect(
      loadNodeSecretKey({ keyFile: file, dataDir, platform: "linux", run: noRun }),
    ).rejects.toThrow(/chmod 600/);
  });

  it.runIf(posix)("rejects a key of the wrong length and a missing file", async () => {
    const { root, dataDir } = setup();
    const file = join(root, "key");
    writeKey(file, 0o600, "c2hvcnQ=");
    await expect(
      loadNodeSecretKey({ keyFile: file, dataDir, platform: "linux", run: noRun }),
    ).rejects.toThrow(/32 random bytes/);
    await expect(
      loadNodeSecretKey({ keyFile: join(root, "nope"), dataDir, platform: "linux", run: noRun }),
    ).rejects.toThrow(/can't be read/);
  });

  it("creates a key in the macOS keychain on first run, then reuses it", async () => {
    const { dataDir } = setup();
    const kc = fakeKeychain();
    const first = await loadNodeSecretKey({ dataDir, platform: "darwin", run: kc.run });
    expect(first.source).toBe("keychain");
    expect(kc.calls[0]).toEqual([
      "security",
      "find-generic-password",
      "-s",
      "turnpanel",
      "-a",
      "node-secret-key",
      "-w",
    ]);
    expect(kc.calls[1]?.[1]).toBe("add-generic-password");
    const second = await loadNodeSecretKey({ dataDir, platform: "darwin", run: kc.run });
    expect(second.key.equals(first.key)).toBe(true);
  });

  it("uses secret-tool on Linux", async () => {
    const { dataDir } = setup();
    const kc = fakeKeychain();
    const first = await loadNodeSecretKey({ dataDir, platform: "linux", run: kc.run });
    const second = await loadNodeSecretKey({ dataDir, platform: "linux", run: kc.run });
    expect(second.key.equals(first.key)).toBe(true);
  });

  it.runIf(posix)("persists a private Linux fallback when secret-tool is missing", async () => {
    const { dataDir } = setup();
    const kc = fakeKeychain();
    const missing: Run = async () => {
      throw new Error("ENOENT");
    };
    const fallback = await loadNodeSecretKey({ dataDir, platform: "linux", run: missing });
    expect(fallback.source).toBe("key-file");
    expect(fallback.keyFile).toBe(`${dataDir}-keys/secret.key`);
    expect((await loadNodeSecretKey({ dataDir, platform: "linux", run: kc.run })).key).toEqual(fallback.key);
  });

  it("explains a Windows DPAPI failure without falling back to a new key", async () => {
    const { dataDir } = setup();
    await expect(loadNodeSecretKey({ dataDir, platform: "win32", run: noRun })).rejects.toThrow(
      /existing key was kept/,
    );
  });
  it("loads a Windows user protected key and keeps the key out of arguments", async () => {
    const { dataDir } = setup();
    const run: Run = async (cmd, args) => {
      expect(cmd).toBe("powershell.exe");
      expect(args).toContain("-NonInteractive");
      expect(args.join(" ")).not.toContain(keyText);
      return { code: 0, stdout: keyText };
    };
    const got = await loadNodeSecretKey({ dataDir, platform: "win32", run });
    expect(got.key).toEqual(Buffer.alloc(32, 7));
    expect(got.source).toBe("keychain");
  });

  it.runIf(process.platform === "win32")(
    "persists and reopens the real Windows DPAPI key",
    async () => {
      const { runProgram } = await import("./run-program.js");
      const { dataDir } = setup();
      const options = { dataDir, platform: "win32" as const, run: runProgram };
      const first = await loadNodeSecretKey(options);
      const second = await loadNodeSecretKey(options);
      expect(first.key).toHaveLength(32);
      expect(second.key).toEqual(first.key);
    },
    30_000,
  );
});
