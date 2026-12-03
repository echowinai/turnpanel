import { homedir } from "node:os";
import { delimiter, dirname } from "node:path";

/**
 * The part of the server's own environment that harnesses on the host (the
 * Super Space) inherit: enough to find programs and a home, nothing else, so
 * server settings and secrets in the environment never reach a harness.
 */
export function loadHostEnvironment(
  env: Record<string, string | undefined> = process.env,
  /**
   * The folder of the Node runtime the server runs on, added at the end of PATH. The desktop app ships Node with npm
   * there, and agents such as Claude Code and Codex install with npm and start with `#!/usr/bin/env node`, while a
   * fresh Mac or Windows PC has neither, and an app opened from the Finder gets only the system folders on PATH. The
   * person's own tools come first; these are the fallback.
   */
  runtimeDir: string = dirname(process.execPath),
): Record<string, string> {
  const keep = [
    "PATH",
    "HOME",
    "USER",
    "LANG",
    "TMPDIR",
    "SystemRoot",
    "ComSpec",
    "PATHEXT",
    "TEMP",
    "TMP",
    "USERPROFILE",
    // Windows: where Git for Windows' bash and the user's tools are looked for.
    "ProgramFiles",
    "ProgramFiles(x86)",
    "ProgramW6432",
    "LOCALAPPDATA",
    "APPDATA",
    "windir",
  ];
  const out: Record<string, string> = {};
  for (const name of keep) {
    const value = env[name];
    if (value) out[name] = value;
  }
  const path = (out.PATH ?? "").split(delimiter).filter(Boolean);
  if (!path.includes(runtimeDir)) out.PATH = [...path, runtimeDir].join(delimiter);
  return out;
}

/**
 * Where a v1 install may be (v1-migration.md section 1), for the first-start importer. `TURNPANEL_V1_APP_DATA` and
 * `TURNPANEL_V1_AGENTS_ROOT` point at an install kept somewhere other than the usual places.
 */
export interface V1Locations {
  platform: NodeJS.Platform;
  home: string;
  appData: string | undefined;
  xdgConfigHome: string | undefined;
  appDataOverride: string | undefined;
  agentsRootOverride: string | undefined;
}

export function loadV1Locations(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): V1Locations {
  return {
    platform,
    home,
    appData: env.APPDATA || undefined,
    xdgConfigHome: env.XDG_CONFIG_HOME || undefined,
    appDataOverride: env.TURNPANEL_V1_APP_DATA || undefined,
    agentsRootOverride: env.TURNPANEL_V1_AGENTS_ROOT || undefined,
  };
}
