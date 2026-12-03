import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { ApiError } from "@turnpanel/api";
import { createPrivateKeyFile } from "./private-key-file.js";

export type KeySource = "key-file" | "credentials-directory" | "keychain";

export interface RunResult {
  code: number;
  stdout: string;
  stderr?: string;
}

/** Runs a program. Injected so tests never touch the real keychain. Rejects when the program is missing. */
export type Run = (cmd: string, args: string[], input?: string) => Promise<RunResult>;

export interface LoadNodeSecretKeyOptions {
  /** TURNPANEL_SECRET_KEY_FILE, read by the caller (only packages/config reads the environment). */
  keyFile?: string | undefined;
  /** $CREDENTIALS_DIRECTORY, read by the caller. */
  credentialsDir?: string | undefined;
  /** The data folder: a key stored inside it would travel with backups and moves. */
  dataDir: string;
  platform: NodeJS.Platform;
  run: Run;
}

const KEYCHAIN_SERVICE = "turnpanel";
const KEYCHAIN_ACCOUNT = "node-secret-key";

/** Chooses the node secret key's source: key file, then systemd credential, then the OS keychain. */
export async function loadNodeSecretKey(
  opts: LoadNodeSecretKeyOptions,
): Promise<{ key: Buffer; source: KeySource; keyFile?: string }> {
  if (opts.keyFile) {
    return { key: readKeyFile(opts.keyFile, opts), source: "key-file" };
  }
  if (opts.credentialsDir) {
    return {
      key: readKeyFile(join(opts.credentialsDir, "turnpanel-secret-key"), opts, "credential"),
      source: "credentials-directory",
    };
  }
  // Once a fallback has been used, keep it even if Secret Service becomes available later.
  const fallback = fallbackKeyFile(opts.dataDir);
  if (opts.platform === "linux" && existsSync(fallback)) {
    return { key: readKeyFile(fallback, opts), source: "key-file", keyFile: fallback };
  }
  try {
    return { key: await keychainKey(opts), source: "keychain" };
  } catch (error) {
    if (opts.platform !== "linux" || !(error instanceof ApiError) || error.code !== "unavailable")
      throw error;
    // Never silently replace a key for an existing encrypted organization when its keyring is locked.
    if (existsSync(join(opts.dataDir, "cluster.db"))) throw error;
    assertKeyOutsideData(fallback, opts.dataDir);
    await createPrivateKeyFile(fallback, generateNodeSecretKey(), opts.platform, opts.run);
    return { key: readKeyFile(fallback, opts), source: "key-file", keyFile: fallback };
  }
}

/** A sibling private folder stays outside data backups and works for headless Linux too. */
export function fallbackKeyFile(dataDir: string): string {
  const data = resolve(dataDir);
  return `${data}-keys/secret.key`;
}

/** Writes nothing; a new key is a base64 string of 32 random bytes. */
export function generateNodeSecretKey(): Buffer {
  return randomBytes(32);
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const absolute = resolve(path);
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(realOrResolved(parent), basename(absolute));
  }
}

export function assertKeyOutsideData(path: string, dataDir: string): void {
  // Resolve links on both sides so a symlink can't smuggle the file past the check.
  const real = realOrResolved(path);
  if (isInside(realOrResolved(dataDir), real)) {
    throw new ApiError(
      "invalid_input",
      `The secret key file ${path} is inside the data folder ${dataDir}. Move it elsewhere, because anyone who gets a copy of the data folder or a backup could read every secret.`,
    );
  }
}

function readKeyFile(
  path: string,
  opts: LoadNodeSecretKeyOptions,
  kind: "file" | "credential" = "file",
): Buffer {
  assertKeyOutsideData(path, opts.dataDir);
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch {
    throw new ApiError(
      "invalid_input",
      `The secret key file ${path} can't be read. Check that it exists and that TurnPanel may open it.`,
    );
  }
  // systemd writes its copy of a credential 0440 root:root in a private, read-only folder and lets the service read
  // it its own way, so a group bit there is systemd's and can't be changed; only a copy anyone may read is refused.
  if (kind === "credential" && opts.platform !== "win32" && (mode & 0o007) !== 0) {
    throw new ApiError(
      "invalid_input",
      `The secret key credential ${path} can be read by every user on this machine. Check the source file the service's LoadCredential= names: it should be readable only by root or the service account (chmod 600).`,
    );
  }
  if (kind === "file" && opts.platform !== "win32" && (mode & 0o077) !== 0) {
    throw new ApiError(
      "invalid_input",
      `The secret key file ${path} can be read by other users. Run: chmod 600 ${path}`,
    );
  }
  const key = Buffer.from(readFileSync(path, "utf8").trim(), "base64");
  if (key.length !== 32) {
    throw new ApiError(
      "invalid_input",
      `The secret key file ${path} must hold 32 random bytes as base64 (44 characters). Make one with: openssl rand -base64 32`,
    );
  }
  return key;
}

async function attempt(
  run: Run,
  cmd: string,
  args: string[],
  input?: string,
): Promise<RunResult | undefined> {
  try {
    return await run(cmd, args, input);
  } catch {
    return undefined;
  }
}

function decodeStored(text: string): Buffer {
  const key = Buffer.from(text.trim(), "base64");
  if (key.length !== 32) {
    throw new ApiError(
      "invalid_input",
      "The secret key in the OS key source is not a 32 byte key. The existing key was kept. Restore the original key or configure its key file outside the data folder.",
    );
  }
  return key;
}

// Windows PowerShell 5.1 ships with Windows 10/11. DPAPI binds the ciphertext to this OS user;
// only ciphertext goes on disk, outside the organization's data folder and its backups.
// CreateNew refuses to replace an existing key, including one that cannot be decrypted.
const windowsKey = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$dir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'TurnPanel\\credentials'
[IO.Directory]::CreateDirectory($dir) | Out-Null
$file = Join-Path $dir 'node-secret-key.dpapi'
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
if (![IO.File]::Exists($file)) {
  $key = New-Object byte[] 32
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($key) } finally { $rng.Dispose() }
  $encrypted = [Security.Cryptography.ProtectedData]::Protect($key, $null, $scope)
  try {
    $stream = [IO.File]::Open($file, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $stream.Write($encrypted, 0, $encrypted.Length) } finally { $stream.Dispose() }
  } catch [IO.IOException] {
    if (![IO.File]::Exists($file)) { throw }
  }
}
$plain = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($file), $null, $scope)
[Console]::Out.Write([Convert]::ToBase64String($plain))
`;

async function keychainKey(opts: LoadNodeSecretKeyOptions): Promise<Buffer> {
  const { run, platform } = opts;
  if (platform === "win32") {
    const result = await attempt(run, "powershell.exe", [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(windowsKey, "utf16le").toString("base64"),
    ]);
    if (result?.code !== 0) {
      throw new ApiError(
        "unavailable",
        "Could not open the Windows DPAPI secret key in %LOCALAPPDATA%\\TurnPanel\\credentials. Check that PowerShell is allowed and you are using the original Windows account. The existing key was kept. You can also configure TURNPANEL_SECRET_KEY_FILE outside the data folder.",
      );
    }
    return decodeStored(result.stdout);
  }
  if (platform === "darwin") {
    const found = await attempt(run, "security", [
      "find-generic-password",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      KEYCHAIN_ACCOUNT,
      "-w",
    ]);
    if (found?.code === 0 && found.stdout.trim() !== "") return decodeStored(found.stdout);
    const key = generateNodeSecretKey();
    // The security tool only takes the value as an argument, so it is visible
    // to other processes of this user for a moment, on first run only.
    const added = await attempt(run, "security", [
      "add-generic-password",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      KEYCHAIN_ACCOUNT,
      "-w",
      key.toString("base64"),
    ]);
    if (added?.code !== 0) {
      throw new ApiError(
        "unavailable",
        "Could not save the secret key in the macOS keychain. Unlock the keychain, or set TURNPANEL_SECRET_KEY_FILE to a key file.",
      );
    }
    return key;
  }
  if (platform === "linux") {
    const lookup = ["lookup", "service", KEYCHAIN_SERVICE, "account", KEYCHAIN_ACCOUNT];
    const found = await attempt(run, "secret-tool", lookup);
    if (found === undefined) {
      throw new ApiError(
        "unavailable",
        "No secret key source found: secret-tool is not installed. Set TURNPANEL_SECRET_KEY_FILE, provide a systemd credential, or install libsecret-tools.",
      );
    }
    if (found.code === 0 && found.stdout.trim() !== "") return decodeStored(found.stdout);
    const key = generateNodeSecretKey();
    const stored = await attempt(
      run,
      "secret-tool",
      [
        "store",
        "--label=TurnPanel node secret key",
        "service",
        KEYCHAIN_SERVICE,
        "account",
        KEYCHAIN_ACCOUNT,
      ],
      key.toString("base64"),
    );
    if (stored?.code !== 0) {
      throw new ApiError(
        "unavailable",
        "Could not save the secret key with secret-tool (is a keyring unlocked?). Set TURNPANEL_SECRET_KEY_FILE to a key file instead.",
      );
    }
    return key;
  }
  throw new ApiError(
    "unavailable",
    "The OS keychain isn't available on this platform yet. Set TURNPANEL_SECRET_KEY_FILE to a key file outside the data folder.",
  );
}
