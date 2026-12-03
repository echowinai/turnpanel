import { loadHostEnvironment } from "./host.js";

/**
 * The native GitHub command wrapper inherits the member process environment. Keep its reader in config too.
 * This function has no module dependencies because it is serialized into the small guest-side executable.
 */
export function loadGithubCommandEnvironment(): Record<string, string | undefined> {
  return { ...process.env };
}

export function githubCommandEnvironmentSource(): string {
  return `const environment = (${loadGithubCommandEnvironment.toString()})();`;
}

/** Server-side gh sessions must never inherit a person's ambient credentials or open a browser. */
export function githubCliEnvironment(directory: string): Record<string, string> {
  const env = loadHostEnvironment();
  return {
    ...env,
    HOME: directory,
    USERPROFILE: directory,
    XDG_CONFIG_HOME: directory,
    GH_CONFIG_DIR: directory,
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
    GH_TELEMETRY_DISABLED: "1",
    DO_NOT_TRACK: "1",
    NO_COLOR: "1",
    LC_ALL: "C",
  };
}
