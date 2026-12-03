import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parse as parseToml } from "smol-toml";
import { type DefaultsContext, envName, SETTINGS, type SettingName, type Settings } from "./settings.js";

export type SettingSource = "env" | "file" | "default";

export interface ServerConfig {
  values: Settings;
  /** Where each value came from; `env` and `file` values are shown read-only in the UI. */
  sources: Record<SettingName, SettingSource>;
  /** DO_NOT_TRACK is honoured even though it isn't a TurnPanel setting. */
  doNotTrack: boolean;
  /** systemd's credentials folder, where the Linux service finds the node secret key (secrets.md §4). */
  credentialsDirectory: string | undefined;
  /** Set by the Docker image. */
  inDocker: boolean;
  /** The operating system the defaults were chosen for (the running one, unless a test says otherwise). */
  platform?: NodeJS.Platform;
  /**
   * How this server was installed, from the systemd unit install.sh writes (`TURNPANEL_INSTALL`): `system` or
   * `user`, or `sysext` for the system extension (distribution.md section 1), whose programs are read-only and
   * updated by whoever runs the computer. Undefined for the desktop app, Docker and a build from source, which the
   * server can't update itself either.
   */
  install: "system" | "user" | "sysext" | undefined;
}

export interface LoadOptions {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  home?: string;
  readFile?: (path: string) => string;
}

export class ConfigError extends Error {}

/**
 * The one place that reads the process environment (config-and-air-gap.md §1).
 * Order: TURNPANEL_<NAME>, then the config file, then the default.
 */
export function loadServerConfig(opts: LoadOptions = {}): ServerConfig {
  const env = opts.env ?? process.env;
  const readFile = opts.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const ctx: DefaultsContext = {
    platform: opts.platform ?? process.platform,
    inDocker: env.TURNPANEL_IN_DOCKER === "1",
    home: opts.home ?? homedir(),
  };

  const filePath = env.TURNPANEL_CONFIG ?? (ctx.inDocker ? "/data/turnpanel.toml" : undefined);
  let file: Record<string, unknown> = {};
  if (filePath) {
    try {
      file = parseToml(readFile(filePath)) as Record<string, unknown>;
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      if (!missing || env.TURNPANEL_CONFIG) {
        throw new ConfigError(`Couldn't read the config file ${filePath}: ${(err as Error).message}`);
      }
    }
  }

  const values = {} as Record<SettingName, unknown>;
  const sources = {} as Record<SettingName, SettingSource>;

  for (const name of Object.keys(SETTINGS) as SettingName[]) {
    const def = SETTINGS[name];
    const variable = envName(name);
    let raw: unknown;
    let source: SettingSource = "default";

    if (def.secret) {
      if (env[variable] !== undefined) {
        throw new ConfigError(
          `${variable} can't hold a secret value directly. Put the value in a file and set ${variable}_FILE to its path.`,
        );
      }
      const pathVar = env[`${variable}_FILE`];
      if (pathVar) {
        raw = readFile(pathVar).trim();
        source = "env";
      }
    } else if (def.fromEnvironment && env[variable] !== undefined && env[variable] !== "") {
      raw = env[variable];
      source = "env";
    } else if (def.fromEnvironment && file[def.key] !== undefined) {
      raw = file[def.key];
      source = "file";
    }

    if (source === "default") {
      values[name] = def.default(ctx);
    } else {
      const parsed = def.schema.safeParse(raw);
      if (!parsed.success) {
        const where = source === "env" ? variable : `${def.key} in ${filePath}`;
        throw new ConfigError(
          `${where} isn't valid: ${parsed.error.issues[0]?.message ?? "invalid value"}. ${def.description}`,
        );
      }
      values[name] = parsed.data;
    }
    sources[name] = source;
  }

  refuseLockOut(values as Settings);

  return {
    values: values as Settings,
    sources,
    doNotTrack: env.DO_NOT_TRACK === "1",
    credentialsDirectory: env.CREDENTIALS_DIRECTORY || undefined,
    inDocker: ctx.inDocker,
    platform: ctx.platform,
    install:
      env.TURNPANEL_INSTALL === "system" ||
      env.TURNPANEL_INSTALL === "user" ||
      env.TURNPANEL_INSTALL === "sysext"
        ? env.TURNPANEL_INSTALL
        : undefined,
  };
}

/**
 * A configuration whose only way to sign in is one that the same configuration turns off would lock everyone out,
 * so it is refused at start instead (identity.md section 3, decided 2026-11-11). What can't be known here (whether
 * the add-on offers `signin`, whether an account is connected) is a Health check instead, and a sign-in link from
 * `turnpanel signin-link` always works.
 */
function refuseLockOut(values: Settings): void {
  const methods = values.signInMethods ?? [];
  if (methods.length !== 1 || methods[0] !== "turnpanel") return;
  const off =
    values.airGap === true
      ? "air_gap is on, which turns Sign in with TurnPanel off"
      : values.signInWithTurnpanel === false
        ? "sign_in_with_turnpanel is off"
        : undefined;
  if (off)
    throw new ConfigError(
      `sign_in_methods names only turnpanel, but ${off}, so nobody could sign in. Add another method to sign_in_methods, or change that setting.`,
    );
}
