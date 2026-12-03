import { newId, secretTools } from "@turnpanel/api";
import { type Database, readJson } from "../storage/database.js";
import { open, seal } from "./cipher.js";

export interface WorkspaceSecretRow {
  id: string;
  name: string;
  binding: secretTools.SecretBinding;
  /** Spaces an admin made it available to (secrets.md §1). */
  spaceIds: string[];
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
}

interface Raw {
  id: string;
  name: string;
  binding: string;
  ciphertext: Uint8Array;
  nonce: Uint8Array;
  space_ids: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
}

/** Workspace secrets are not tied to a space, so the AAD is the row alone. */
const aad = (id: string) => `workspace-secret:${id}`;

function toRow(r: Raw): WorkspaceSecretRow {
  return {
    id: r.id,
    name: r.name,
    // Internal secrets (SMTP, VAPID) are stored with a broker binding; stored as `{"mode":"broker"}`.
    binding: readJson(secretTools.secretBinding, r.binding, "workspace_secrets.binding"),
    spaceIds: JSON.parse(r.space_ids) as string[],
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastUsedAt: r.last_used_at,
  };
}

/** Workspace secrets in the cluster directory, under the workspace data key (data-schemas.md §5). */
export class WorkspaceSecrets {
  private readonly keyOf: () => Buffer;

  /** The key may be a function: a node that joins a cluster is handed the workspace's key after it started. */
  constructor(
    private readonly db: Database,
    dataKey: Buffer | (() => Buffer),
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.keyOf = typeof dataKey === "function" ? dataKey : () => dataKey;
  }

  list(): WorkspaceSecretRow[] {
    return this.db.all<Raw>("select * from workspace_secrets order by name").map(toRow);
  }

  get(name: string): WorkspaceSecretRow | undefined {
    const r = this.db.get<Raw>("select * from workspace_secrets where name = ?", [name]);
    return r ? toRow(r) : undefined;
  }

  /** Creates or replaces a secret by name. Keeps its spaces unless `spaceIds` is given. */
  put(input: {
    name: string;
    value: string;
    binding?: secretTools.SecretBinding;
    spaceIds?: string[];
    by: string | null;
  }): WorkspaceSecretRow {
    const now = this.clock().toISOString();
    const existing = this.db.get<Raw>("select * from workspace_secrets where name = ?", [input.name]);
    const id = existing?.id ?? newId("secret");
    const { ciphertext, nonce } = seal(input.value, this.keyOf(), aad(id));
    const binding = JSON.stringify(input.binding ?? { mode: "broker" });
    const mode = (input.binding ?? { mode: "broker" }).mode;
    if (existing) {
      this.db.run(
        "update workspace_secrets set mode = ?, binding = ?, ciphertext = ?, nonce = ?, space_ids = ?, updated_at = ? where id = ?",
        [
          mode,
          binding,
          ciphertext,
          nonce,
          JSON.stringify(input.spaceIds ?? JSON.parse(existing.space_ids)),
          now,
          id,
        ],
      );
    } else {
      this.db.run(
        `insert into workspace_secrets (id, name, mode, binding, ciphertext, nonce, space_ids, created_by, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.name,
          mode,
          binding,
          ciphertext,
          nonce,
          JSON.stringify(input.spaceIds ?? []),
          input.by,
          now,
          now,
        ],
      );
    }
    const row = this.get(input.name);
    if (!row) throw new Error(`Organization secret ${input.name} was not saved.`);
    return row;
  }

  delete(name: string): boolean {
    return this.db.run("delete from workspace_secrets where name = ?", [name]).changes > 0;
  }

  /** The plaintext, for TurnPanel's own use (SMTP, VAPID) and for delivery. Never returned by a tool. */
  reveal(name: string): string | undefined {
    const r = this.db.get<Raw>("select * from workspace_secrets where name = ?", [name]);
    if (!r) return undefined;
    return open(Buffer.from(r.ciphertext), Buffer.from(r.nonce), this.keyOf(), aad(r.id));
  }

  touch(id: string): void {
    this.db.run("update workspace_secrets set last_used_at = ? where id = ?", [
      this.clock().toISOString(),
      id,
    ]);
  }
}
