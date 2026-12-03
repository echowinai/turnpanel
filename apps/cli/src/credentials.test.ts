import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type CommandRunner, CredentialStore, DEFAULT_URL, resolveCredential } from "./credentials.js";

const home = () => mkdtemp(join(tmpdir(), "tp-cli-"));

function fakeKeychain() {
  const items = new Map<string, string>();
  const calls: string[][] = [];
  const run: CommandRunner = async (_cmd, args) => {
    calls.push(args);
    const account = args[args.indexOf("-a") + 1] ?? "";
    if (args[0] === "add-generic-password") {
      items.set(account, args[args.indexOf("-w") + 1] ?? "");
      return { code: 0, stdout: "" };
    }
    if (args[0] === "find-generic-password") {
      const v = items.get(account);
      return v ? { code: 0, stdout: `${v}\n` } : { code: 44, stdout: "" };
    }
    items.delete(account);
    return { code: 0, stdout: "" };
  };
  return { run, items, calls };
}

describe("stored credentials", () => {
  // Windows has no POSIX modes; the 0600 file is the Linux behaviour, which is what this checks.
  it.skipIf(process.platform === "win32")("keeps the key in a 0600 file on Linux", async () => {
    const dir = await home();
    const store = new CredentialStore({ home: dir, platform: "linux" });
    expect(await store.save("http://node.example.test:7337", "tp_key_one")).toBe("file");
    expect((await stat(store.path)).mode & 0o777).toBe(0o600);
    expect(await store.load()).toEqual({
      url: "http://node.example.test:7337",
      key: "tp_key_one",
      source: "file",
    });
    expect(await store.clear()).toBe(true);
    expect(await store.load()).toBeUndefined();
  });

  it("prefers the macOS Keychain and leaves the key out of the file", async () => {
    const dir = await home();
    const kc = fakeKeychain();
    const store = new CredentialStore({ home: dir, platform: "darwin", run: kc.run });
    expect(await store.save("http://node.example.test:7337", "tp_key_two")).toBe("keychain");
    expect(await readFile(store.path, "utf8")).not.toContain("tp_key_two");
    expect((await store.load())?.key).toBe("tp_key_two");
    await store.clear();
    expect(kc.items.size).toBe(0);
  });

  it("falls back to the file when the Keychain refuses", async () => {
    const dir = await home();
    const store = new CredentialStore({
      home: dir,
      platform: "darwin",
      run: async () => ({ code: 1, stdout: "" }),
    });
    expect(await store.save("http://node.example.test:7337", "tp_key_three")).toBe("file");
    expect((await store.load())?.key).toBe("tp_key_three");
  });
});

describe("resolveCredential", () => {
  it("lets the environment win over a stored key", async () => {
    const store = new CredentialStore({ home: await home(), platform: "linux" });
    await store.save("http://stored.example.test", "tp_key_stored");
    const cred = await resolveCredential({ url: "http://env.example.test/", token: "tp_job_env" }, store);
    expect(cred).toEqual({ url: "http://env.example.test", token: "tp_job_env", source: "environment" });
  });

  it("uses the stored key and address when the environment is empty", async () => {
    const store = new CredentialStore({ home: await home(), platform: "linux" });
    await store.save("http://stored.example.test", "tp_key_stored");
    expect(await resolveCredential({ url: undefined, token: undefined }, store)).toEqual({
      url: "http://stored.example.test",
      token: "tp_key_stored",
      source: "file",
    });
  });

  it("never sends a stored key to a different server", async () => {
    const store = new CredentialStore({ home: await home(), platform: "linux" });
    await store.save("http://stored.example.test", "tp_key_stored");
    const cred = await resolveCredential({ url: "http://other.example.test", token: undefined }, store);
    expect(cred).toEqual({ url: "http://other.example.test", token: undefined, source: "none" });
  });

  it("falls back to the default local address when signed out", async () => {
    const store = new CredentialStore({ home: await home(), platform: "linux" });
    expect((await resolveCredential({ url: undefined, token: undefined }, store)).url).toBe(DEFAULT_URL);
  });
});
