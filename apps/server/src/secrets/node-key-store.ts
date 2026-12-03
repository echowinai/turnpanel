import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { ApiError } from "@turnpanel/api";
import { generateNodeSecretKey, type KeySource, type Run } from "./node-key.js";

/**
 * Where the node secret key lives, seen from rotation (secrets.md section 4). A rotation stages the new
 * key next to the old one, re-encrypts everything, and only then makes the new key the key and drops the
 * old, so a crash at any point leaves both and the work can be run again.
 */
export interface NodeKeyStore {
  /** A new key that was staged by a rotation that has not finished. */
  pending(): Promise<Buffer | undefined>;
  /** Saves a new key beside the current one. */
  stage(key: Buffer): Promise<void>;
  /** Makes the staged key the key, and removes the old one and the staged copy. */
  promote(key: Buffer): Promise<void>;
  /** Forgets a staged key, for a rotation that already finished. */
  clearPending(): Promise<void>;
}

const SERVICE = "turnpanel";
const ACCOUNT = "node-secret-key";
const NEXT_ACCOUNT = "node-secret-key-next";

function decode(text: string, where: string): Buffer {
  const key = Buffer.from(text.trim(), "base64");
  if (key.length !== 32) {
    throw new ApiError(
      "invalid_input",
      `The staged key in ${where} isn't 32 bytes. Remove it and run the rotation again.`,
    );
  }
  return key;
}

function keyFileStore(path: string): NodeKeyStore {
  const next = `${path}.next`;
  const write = (file: string, key: Buffer): void => {
    writeFileSync(file, `${key.toString("base64")}\n`, { mode: 0o600 });
    try {
      // The mode in writeFileSync is ignored for a file that exists.
      chmodSync(file, 0o600);
    } catch {
      // Windows has no modes.
    }
  };
  return {
    async pending() {
      return existsSync(next) ? decode(readFileSync(next, "utf8"), next) : undefined;
    },
    async stage(key) {
      write(next, key);
    },
    async promote(key) {
      const tmp = `${path}.tmp`;
      write(tmp, key);
      renameSync(tmp, path);
      rmSync(next, { force: true });
    },
    async clearPending() {
      rmSync(next, { force: true });
    },
  };
}

function keychainStore(platform: NodeJS.Platform, run: Run): NodeKeyStore {
  const fail = (what: string): never => {
    throw new ApiError(
      "unavailable",
      `${what} Unlock the keychain, or set TURNPANEL_SECRET_KEY_FILE to a key file outside the data folder and rotate again.`,
    );
  };
  const find = async (account: string): Promise<string | undefined> => {
    try {
      const r =
        platform === "darwin"
          ? await run("security", ["find-generic-password", "-s", SERVICE, "-a", account, "-w"])
          : await run("secret-tool", ["lookup", "service", SERVICE, "account", account]);
      return r.code === 0 && r.stdout.trim() !== "" ? r.stdout : undefined;
    } catch {
      return undefined;
    }
  };
  const save = async (account: string, key: Buffer): Promise<void> => {
    const value = key.toString("base64");
    const r =
      platform === "darwin"
        ? await run("security", ["add-generic-password", "-U", "-s", SERVICE, "-a", account, "-w", value])
        : await run(
            "secret-tool",
            ["store", "--label=TurnPanel node secret key", "service", SERVICE, "account", account],
            value,
          );
    if (r.code !== 0) fail("The OS keychain refused the new key.");
  };
  const remove = async (account: string): Promise<void> => {
    try {
      if (platform === "darwin")
        await run("security", ["delete-generic-password", "-s", SERVICE, "-a", account]);
      else await run("secret-tool", ["clear", "service", SERVICE, "account", account]);
    } catch {
      // Already gone.
    }
  };
  return {
    async pending() {
      const text = await find(NEXT_ACCOUNT);
      return text ? decode(text, "the OS keychain") : undefined;
    },
    stage: (key) => save(NEXT_ACCOUNT, key),
    async promote(key) {
      await save(ACCOUNT, key);
      await remove(NEXT_ACCOUNT);
    },
    clearPending: () => remove(NEXT_ACCOUNT),
  };
}

/** The store for where the running node got its key, or undefined when that source can't be changed from here. */
export function nodeKeyStoreFor(opts: {
  source: KeySource | undefined;
  keyFile: string | undefined;
  credentialsDir: string | undefined;
  platform: NodeJS.Platform;
  run: Run;
}): NodeKeyStore | undefined {
  if (opts.source === "key-file" && opts.keyFile) return keyFileStore(opts.keyFile);
  if (opts.source === "keychain" && (opts.platform === "darwin" || opts.platform === "linux")) {
    return keychainStore(opts.platform, opts.run);
  }
  return undefined;
}

/** Why a key can't be rotated from here, in words for the person at the terminal. */
export function cannotRotate(source: KeySource | undefined): string {
  if (source === "credentials-directory") {
    return "This node's key comes from a systemd credential, which TurnPanel can't change. Put the key in a file outside the data folder, set TURNPANEL_SECRET_KEY_FILE to it, restart, and rotate again.";
  }
  return "This node's key source can't be changed from here. Use a key file (TURNPANEL_SECRET_KEY_FILE) or the OS keychain, then rotate again.";
}

export { generateNodeSecretKey };
