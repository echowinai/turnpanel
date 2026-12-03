import { homedir } from "node:os";

export interface CliEnvironment {
  /** TURNPANEL_URL: the server to talk to. */
  url: string | undefined;
  /** TURNPANEL_TOKEN: a person key, or a job or run token inside a space. */
  token: string | undefined;
  /** NO_COLOR is set (no-color.org: any non-empty value). */
  noColor: boolean;
  /** The person's home directory, where the CLI keeps its stored credentials. */
  home: string;
}

const nonEmpty = (v: string | undefined): string | undefined => (v && v.trim() !== "" ? v.trim() : undefined);

/** What the `turnpanel` CLI reads from the environment (cli.md §1, §5). */
export function loadCliEnvironment(env: Record<string, string | undefined> = process.env): CliEnvironment {
  return {
    url: nonEmpty(env.TURNPANEL_URL),
    token: nonEmpty(env.TURNPANEL_TOKEN),
    noColor: nonEmpty(env.NO_COLOR) !== undefined,
    home: nonEmpty(env.HOME) ?? nonEmpty(env.USERPROFILE) ?? homedir(),
  };
}
