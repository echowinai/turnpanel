import type { GithubAccounts } from "./accounts.js";
import type { GithubCli } from "./cli.js";
import type { GithubClient } from "./client.js";
import type { GithubSelections } from "./selection.js";

/** GitHub is optional for a terminal. A missing or broken sign-in must not prevent opening a shell. */
export async function prepareGithubTerminal(input: {
  personId: string;
  spaceId: string;
  env: Record<string, string>;
  redact: { name: string; value: string }[];
  accounts: Pick<GithubAccounts, "current" | "rememberToken">;
  selections: Pick<GithubSelections, "resolve" | "metadata">;
  client: Pick<GithubClient, "host" | "unavailable">;
  cli: Pick<GithubCli, "refresh">;
}): Promise<void> {
  const { env, personId, spaceId, accounts, selections, client, cli } = input;
  try {
    if (client.unavailable()) throw new Error("GitHub is switched off.");
    const selected = selections.resolve(spaceId, personId);
    const current = accounts.current(personId);
    const meta = selected
      ? selections.metadata(spaceId, personId)
      : env.GH_TOKEN === current?.token
        ? current?.user
        : undefined;
    if (meta?.host && meta.host !== client.host()) throw new Error("GitHub host changed.");
    const token =
      meta?.method === "device" && typeof meta.cliSecretId === "string"
        ? await cli.refresh(selected?.ownerId ?? personId, meta.cliSecretId)
        : (selected?.value ?? env.GH_TOKEN);
    env.GH_HOST = client.host();
    if (token) {
      env.GH_TOKEN = token;
      if (env.GH_HOST !== "github.com") env.GH_ENTERPRISE_TOKEN = token;
      input.redact.push({ name: "GH_TOKEN", value: token });
      accounts.rememberToken(personId, token);
    }
  } catch {
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"])
      delete env[name];
  }
}
