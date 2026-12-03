import { ApiError } from "@turnpanel/api";
import type { SpaceSecrets } from "../secrets/store.js";
import type { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import type { Database } from "../storage/database.js";

export interface WebWorkspaceSettings {
  /** `turnpanel`, `byok:<name>` or `none`. TurnPanel's own is the default (web.md §2). */
  provider: string;
  /** Spaces that may use the workspace's provider. */
  allowedSpaces: "all" | string[];
}

export interface WebSpaceSettings {
  provider: string;
  secretId: string | null;
}

const workspaceKey = (name: string) => `web.search.${name}`;

function isByok(provider: string): provider is `byok:${string}` {
  return provider.startsWith("byok:");
}

/**
 * Where the search provider choices live: the workspace's in the directory's settings, a space's in
 * its `web_settings` row (data-schemas.md). Keys are secrets with broker delivery and are never read
 * back out except to make the call.
 */
export class WebSettingsStore {
  constructor(
    private readonly o: {
      cluster: Database;
      spaceDb(spaceId: string): Database;
      spaceSecrets: SpaceSecrets;
      workspaceSecrets: WorkspaceSecrets;
    },
  ) {}

  workspace(): WebWorkspaceSettings {
    const row = this.o.cluster.get<{ settings: string }>("select settings from workspace limit 1");
    const web = (row ? (JSON.parse(row.settings) as { web?: Partial<WebWorkspaceSettings> }) : {}).web ?? {};
    return { provider: web.provider ?? "turnpanel", allowedSpaces: web.allowedSpaces ?? "all" };
  }

  workspaceHasCredential(provider: string): boolean {
    return isByok(provider) && this.o.workspaceSecrets.get(workspaceKey(provider.slice(5))) !== undefined;
  }

  workspaceCredential(name: string): string | undefined {
    return this.o.workspaceSecrets.reveal(workspaceKey(name));
  }

  setWorkspace(input: WebWorkspaceSettings & { credential?: string; by: string }): void {
    if (isByok(input.provider)) {
      const name = input.provider.slice(5);
      if (input.credential) {
        validateCredential(name, input.credential);
        this.o.workspaceSecrets.put({ name: workspaceKey(name), value: input.credential, by: input.by });
      } else if (!this.o.workspaceSecrets.get(workspaceKey(name))) {
        throw new ApiError(
          "invalid_input",
          `${name} needs a credential: its API key, or for SearXNG the address of the instance.`,
        );
      }
    }
    this.o.cluster.transaction(() => {
      const row = this.o.cluster.get<{ settings: string }>("select settings from workspace limit 1");
      if (!row) throw new ApiError("unavailable", "This organization isn't set up yet.");
      const settings = JSON.parse(row.settings) as Record<string, unknown>;
      settings.web = { provider: input.provider, allowedSpaces: input.allowedSpaces };
      this.o.cluster.run("update workspace set settings = ?", [JSON.stringify(settings)]);
    });
  }

  space(spaceId: string): WebSpaceSettings | undefined {
    const row = this.o
      .spaceDb(spaceId)
      .get<{ provider: string; secret_id: string | null }>(
        "select provider, secret_id from web_settings limit 1",
      );
    return row ? { provider: row.provider, secretId: row.secret_id } : undefined;
  }

  spaceCredential(spaceId: string, secretId: string): string | undefined {
    try {
      return this.o.spaceSecrets.secrets(spaceId).reveal(secretId);
    } catch {
      return undefined; // the secret was deleted from the Secrets page
    }
  }

  spaceHasCredential(spaceId: string, secretId: string | null): boolean {
    return Boolean(secretId && this.o.spaceSecrets.secrets(spaceId).get(secretId));
  }

  /** `default` removes the space's override. */
  setSpace(spaceId: string, provider: string, credential: string | undefined, by: string): void {
    const db = this.o.spaceDb(spaceId);
    if (provider === "default") {
      db.run("delete from web_settings");
      return;
    }
    let secretId: string | null = null;
    if (isByok(provider)) {
      const name = provider.slice(5);
      const store = this.o.spaceSecrets.secrets(spaceId);
      if (credential) {
        validateCredential(name, credential);
        secretId = store.put({
          name: workspaceKey(name),
          scope: "space",
          userId: null,
          binding: { mode: "broker" },
          value: credential,
          by,
        }).row.id;
      } else {
        secretId = store.list().find((s) => s.name === workspaceKey(name) && s.scope === "space")?.id ?? null;
        if (!secretId) {
          throw new ApiError(
            "invalid_input",
            `${name} needs a credential: its API key, or for SearXNG the address of the instance.`,
          );
        }
      }
    }
    db.transaction(() => {
      db.run("delete from web_settings");
      db.run("insert into web_settings (provider, secret_id) values (?, ?)", [provider, secretId]);
    });
  }
}

function validateCredential(name: string, credential: string): void {
  if (name !== "searxng") return;
  let url: URL;
  try {
    url = new URL(credential);
  } catch {
    throw new ApiError(
      "invalid_input",
      "SearXNG needs the address of your instance, like https://search.example.org.",
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ApiError("invalid_input", "The SearXNG address must start with http:// or https://.");
  }
}
