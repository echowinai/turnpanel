import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Database } from "../storage/database.js";
import {
  assertKeyOutsideData,
  fallbackKeyFile,
  generateNodeSecretKey,
  loadNodeSecretKey,
  type Run,
} from "./node-key.js";
import { createPrivateKeyFile } from "./private-key-file.js";
import { unwrap } from "./workspace-key.js";

/** Prepare the shell's paths on every launch, independent of any agents tree. */
export async function prepareDesktopStorage(opts: {
  configDir: string;
  dataDir: string;
  preferredKeyFile?: string;
  platform: NodeJS.Platform;
  run: Run;
  log(message: string): void;
}): Promise<string> {
  const { platform, run, log } = opts;
  const configDir = resolve(opts.configDir);
  const dataDir = resolve(opts.dataDir);
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const selection = join(configDir, "key-selection.json");
  const own = join(configDir, "keys", "secret.key");
  assertKeyOutsideData(own, dataDir);
  const remembered = existsSync(selection)
    ? (JSON.parse(readFileSync(selection, "utf8")) as { keyFile: string }).keyFile
    : undefined;
  // The documented nightly workaround used a sibling of the shell's config directory.
  const workaround =
    platform === "win32" ? join(dirname(configDir), "TurnPanel-keys", "secret.key") : undefined;
  // Where earlier versions kept a key when the selection was lost: the preserved OS key, and the
  // `<data>-keys` sibling used by the Windows/macOS background service and the Linux fallback.
  const osCopy = join(configDir, "keys", "os-secret.key");
  const discovered = new Set(
    // Resolved like every candidate: the sibling path uses "/", which Windows normalizes.
    [own, osCopy, workaround, fallbackKeyFile(dataDir)]
      .filter((f): f is string => !!f)
      .map((f) => resolve(f)),
  );
  const files = [
    ...new Set(
      [opts.preferredKeyFile, remembered, ...discovered]
        .filter((f): f is string => !!f)
        .map((file) => resolve(file)),
    ),
  ];
  const cluster = join(dataDir, "cluster.db");
  let wrapped: { node_id: string; wrapped_data_key: Uint8Array } | undefined;
  if (existsSync(cluster)) {
    // Use the storage owner and the existing wrapping contract to select a key, never trial startup.
    const db = Database.openReadOnly(cluster, "cluster");
    try {
      const identity = JSON.parse(readFileSync(join(dataDir, "node", "node.json"), "utf8")) as { id: string };
      wrapped = db.get("select node_id, wrapped_data_key from node_keys where node_id = ?", [identity.id]);
    } finally {
      db.close();
    }
  }
  const matches = (key: Buffer): boolean => {
    if (!wrapped) return true;
    const packed = Buffer.from(wrapped.wrapped_data_key);
    try {
      unwrap({ nonce: packed.subarray(0, 12), wrapped: packed.subarray(12) }, key, wrapped.node_id);
      return true;
    } catch {
      return false;
    }
  };
  const remember = (keyFile: string): string => {
    writeFileSync(selection, `${JSON.stringify({ keyFile })}\n`, { mode: 0o600 });
    log(`Using secret key file ${keyFile}; TURNPANEL_DATA_DIR=${dataDir}`);
    return keyFile;
  };
  const tried: string[] = [];
  for (const file of files) {
    try {
      // Only a file that is really absent is skipped; one that can't be opened is reported.
      if (discovered.has(file) && !statSync(file, { throwIfNoEntry: false })) continue;
      const loaded = await loadNodeSecretKey({ keyFile: file, dataDir, platform, run });
      if (matches(loaded.key)) return remember(file);
      log(`Key file ${file} does not decrypt this organization; trying the saved sources.`);
      tried.push(`${file} (a different key)`);
    } catch (error) {
      // A configured invalid key must not silently create a new organization key.
      if (!wrapped) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      log(`Could not use key file ${file}: ${reason}`);
      tried.push(`${file} (${reason})`);
    }
  }
  if (wrapped) {
    const osSource =
      platform === "win32"
        ? "the Windows DPAPI key"
        : platform === "darwin"
          ? "the macOS keychain"
          : "the OS keyring";
    let loaded: Awaited<ReturnType<typeof loadNodeSecretKey>>;
    try {
      loaded = await loadNodeSecretKey({ dataDir, platform, run });
    } catch (error) {
      tried.push(`${osSource} (${error instanceof Error ? error.message : String(error)})`);
      throw noKey(dataDir, tried);
    }
    if (!matches(loaded.key)) {
      tried.push(`${osSource} (a different key)`);
      throw noKey(dataDir, tried);
    }
    // Keep a conflicting shell key intact while preserving the working OS key separately.
    const exportedFile = existsSync(own) ? osCopy : own;
    assertKeyOutsideData(exportedFile, dataDir);
    await createPrivateKeyFile(exportedFile, loaded.key, platform, run);
    const exported = await loadNodeSecretKey({ keyFile: exportedFile, dataDir, platform, run });
    if (!matches(exported.key))
      throw new Error(
        "The shell key differs from the OS key. Restore the configured key file; existing keys were kept.",
      );
    log("Preserved the existing OS key in the shell's private key file.");
    return remember(exportedFile);
  } else {
    await createPrivateKeyFile(own, generateNodeSecretKey(), platform, run);
    await loadNodeSecretKey({ keyFile: own, dataDir, platform, run });
  }
  return remember(own);
}

function noKey(dataDir: string, tried: string[]): Error {
  // One line: the shell shows the last line of the log on its splash.
  return new Error(
    `None of the configured keys decrypts the organization in ${dataDir}. Checked: ${tried.join("; ")}. Restore its original key file, or set TURNPANEL_SECRET_KEY_FILE to it. Existing keys and data were kept.`,
  );
}
