import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CliEnvironment } from "@turnpanel/config";

/** Where `turnpanel` talks when nothing else says (the direct listener's default port). */
export const DEFAULT_URL = "http://127.0.0.1:7337";

const KEYCHAIN_SERVICE = "turnpanel";

export interface Credential {
  url: string;
  /** Undefined when nobody is signed in. */
  token: string | undefined;
  source: "environment" | "keychain" | "file" | "none";
}

/** Runs a program and gives back its exit code and output. Injected so tests never touch a real keychain. */
export type CommandRunner = (command: string, args: string[]) => Promise<{ code: number; stdout: string }>;

export const runCommand: CommandRunner = (command, args) =>
  new Promise((resolve) => {
    execFile(command, args, { encoding: "utf8" }, (err, stdout) => {
      const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      resolve({ code, stdout: String(stdout ?? "") });
    });
  });

interface StoredFile {
  url: string;
  /** Present when the key is in the file; absent when it lives in the OS keychain. */
  key?: string;
  storage?: "keychain" | "file";
}

export interface CredentialStoreOptions {
  home: string;
  platform?: NodeJS.Platform;
  run?: CommandRunner;
}

/**
 * Stored sign-in for a person's machine (cli.md §1): the macOS Keychain where there is one,
 * otherwise `~/.config/turnpanel/credentials` with mode 0600.
 */
export class CredentialStore {
  readonly path: string;
  private readonly platform: NodeJS.Platform;
  private readonly run: CommandRunner;

  constructor(opts: CredentialStoreOptions) {
    this.path = join(opts.home, ".config", "turnpanel", "credentials");
    this.platform = opts.platform ?? process.platform;
    this.run = opts.run ?? runCommand;
  }

  private async readFile(): Promise<StoredFile | undefined> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, "utf8"));
      if (typeof parsed === "object" && parsed !== null && typeof (parsed as StoredFile).url === "string") {
        return parsed as StoredFile;
      }
    } catch {
      // No file, or one we can't read: the same as not signed in.
    }
    return undefined;
  }

  async load(): Promise<{ url: string; key: string; source: "keychain" | "file" } | undefined> {
    const stored = await this.readFile();
    if (!stored) return undefined;
    if (stored.key) return { url: stored.url, key: stored.key, source: "file" };
    if (stored.storage === "keychain") {
      const found = await this.run("security", [
        "find-generic-password",
        "-s",
        KEYCHAIN_SERVICE,
        "-a",
        stored.url,
        "-w",
      ]);
      const key = found.stdout.trim();
      if (found.code === 0 && key) return { url: stored.url, key, source: "keychain" };
    }
    return undefined;
  }

  async save(url: string, key: string): Promise<"keychain" | "file"> {
    let storage: "keychain" | "file" = "file";
    if (this.platform === "darwin") {
      // `security` only takes the secret as an argument, so it is briefly visible to other
      // processes of the same user while it runs. The file fallback has no such window.
      const added = await this.run("security", [
        "add-generic-password",
        "-U",
        "-s",
        KEYCHAIN_SERVICE,
        "-a",
        url,
        "-w",
        key,
      ]);
      if (added.code === 0) storage = "keychain";
    }
    const body: StoredFile = storage === "keychain" ? { url, storage } : { url, key, storage };
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    // writeFile's mode is ignored when the file already exists.
    await chmod(this.path, 0o600).catch(() => undefined);
    return storage;
  }

  /** Forgets the stored key. Returns false when there was nothing to forget. */
  async clear(): Promise<boolean> {
    const stored = await this.readFile();
    if (!stored) return false;
    if (stored.storage === "keychain") {
      await this.run("security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", stored.url]);
    }
    await rm(this.path, { force: true });
    return true;
  }
}

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/**
 * Which server and credential to use. TURNPANEL_URL and TURNPANEL_TOKEN always win; a stored key is
 * used only for the server it was issued by, so it is never sent to a different TURNPANEL_URL.
 */
export async function resolveCredential(
  env: Pick<CliEnvironment, "url" | "token">,
  store: CredentialStore,
  flagUrl?: string,
): Promise<Credential> {
  const wantedUrl = flagUrl ?? env.url;
  if (env.token) {
    const stored = wantedUrl ? undefined : await store.load();
    return {
      url: trimSlash(wantedUrl ?? stored?.url ?? DEFAULT_URL),
      token: env.token,
      source: "environment",
    };
  }
  const stored = await store.load();
  if (stored && (!wantedUrl || trimSlash(wantedUrl) === trimSlash(stored.url))) {
    return { url: trimSlash(stored.url), token: stored.key, source: stored.source };
  }
  return { url: trimSlash(wantedUrl ?? DEFAULT_URL), token: undefined, source: "none" };
}
