import { readFileSync } from "node:fs";
import type { ServerConfig, SettingName } from "@turnpanel/config";

/**
 * Organization secrets a deployment can hand the server as a file (config-and-air-gap.md section 1, decided
 * 2026-11-11 for TurnPanel Cloud, whose fleet agent writes them). The one place that knows which secret a file
 * setting replaces: the account connection and the tunnel ask here before the stored secret, so a managed value
 * always wins and nothing else needs to know where it came from. The file is read on each use, so a value the
 * deployment replaces (a rotated token) takes effect without a restart, and nothing of it is copied into the
 * directory.
 */
const FILE_SETTINGS: Readonly<Record<string, SettingName>> = {
  "account.device_token": "accountDeviceTokenFile",
  "tunnel.licence": "tunnelLicenceFile",
};

export interface ManagedSecret {
  /** The file the configuration names. */
  path: string;
  /** Its contents, trimmed; undefined while the file is missing, unreadable or empty. */
  value: string | undefined;
}

/** The secret the configuration gives as a file, or undefined when it doesn't manage this one. */
export function managedSecret(
  config: ServerConfig,
  name: string,
  read: (path: string) => string = (p) => readFileSync(p, "utf8"),
): ManagedSecret | undefined {
  const setting = FILE_SETTINGS[name];
  if (!setting) return undefined;
  const path = config.values[setting];
  if (typeof path !== "string" || path === "") return undefined;
  try {
    const value = read(path).trim();
    return { path, value: value || undefined };
  } catch {
    // Not there yet (the fleet agent writes it before the first start, but a missing file must not stop the server).
    return { path, value: undefined };
  }
}
