import { spawnSync } from "node:child_process";
import { createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * v1's secret encoding, read with v1's key (docs/specs/v1-migration.md section 3). A stored value is
 * `aes:` plus base64 of iv (12 bytes), tag (16) and AES-256-GCM ciphertext; `plain:` plus base64
 * for installs that had no keychain; `enc:` is Electron's safeStorage, which only Electron can open.
 * A value that can't be opened is reported, never guessed.
 */

export interface V1KeySource {
  /** The 32-byte key, or null when this machine can't produce it. */
  key(): Buffer | null;
}

const KEY_BYTES = 32;
const HEX_KEY = /^[0-9a-f]{64}$/i;

function parseKey(raw: Buffer): Buffer | null {
  if (raw.length === KEY_BYTES) return Buffer.from(raw);
  const text = raw.toString("utf8").trim();
  return HEX_KEY.test(text) ? Buffer.from(text, "hex") : null;
}

export interface KeySourceOptions {
  platform: NodeJS.Platform;
  /** v1's application data folder: a headless install keeps `secret-key` here. */
  appData: string | null;
  /** `$CREDENTIALS_DIRECTORY` under systemd. */
  credentialsDirectory?: string | undefined;
  /** Tests replace the call to macOS `security`. */
  readKeychain?: () => Buffer | null;
}

/** macOS keeps v1's key in the login keychain; Linux services keep it in a systemd credential or a file. */
export function osKeySource(o: KeySourceOptions): V1KeySource {
  return {
    key() {
      if (o.credentialsDirectory) {
        try {
          const k = parseKey(readFileSync(join(o.credentialsDirectory, "turnpanel-secret-key")));
          if (k) return k;
        } catch {
          // Not provided by this unit: try the file.
        }
      }
      if (o.appData) {
        try {
          const k = parseKey(readFileSync(join(o.appData, "secret-key")));
          if (k) return k;
        } catch {
          // No key file.
        }
      }
      if (o.platform === "darwin") {
        if (o.readKeychain) return o.readKeychain();
        const found = spawnSync(
          "/usr/bin/security",
          ["find-generic-password", "-s", "TurnPanel Secrets Key", "-a", "turnpanel", "-w"],
          { encoding: "utf8", timeout: 10_000 },
        );
        if (found.status === 0) return parseKey(Buffer.from(found.stdout.trim(), "utf8"));
      }
      return null;
    },
  };
}

export type Decoded = { ok: true; value: string } | { ok: false; reason: string };

export function decodeV1Secret(stored: string, source: V1KeySource): Decoded {
  if (stored.startsWith("plain:")) {
    return { ok: true, value: Buffer.from(stored.slice(6), "base64").toString("utf8") };
  }
  if (stored.startsWith("aes:")) {
    const key = source.key();
    if (!key) {
      return {
        ok: false,
        reason:
          "v1's secret key isn't available on this machine (it is in the macOS keychain, a systemd credential or the secret-key file).",
      };
    }
    try {
      const buf = Buffer.from(stored.slice(4), "base64");
      if (buf.length < 28) return { ok: false, reason: "the stored value is too short to be valid." };
      const d = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return { ok: true, value: Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8") };
    } catch {
      return {
        ok: false,
        reason: "the key available here does not open it (it was written with a different key).",
      };
    }
  }
  if (stored.startsWith("enc:")) {
    return {
      ok: false,
      reason:
        "it was encrypted by the operating system's own store for the v1 app, which only that app can read.",
    };
  }
  // A value from before secrets were encrypted is bare text.
  return { ok: true, value: stored };
}
