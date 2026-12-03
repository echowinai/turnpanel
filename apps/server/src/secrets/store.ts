import { newId, secretTools } from "@turnpanel/api";
import { type Database, readJson } from "../storage/database.js";
import { keyOf, type NodeKey, open, seal } from "./cipher.js";

export type SecretScope = "space" | "person";

export interface SecretRow {
  id: string;
  name: string;
  scope: SecretScope;
  userId: string | null;
  binding: secretTools.SecretBinding;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
}

interface Raw {
  id: string;
  name: string;
  scope: SecretScope;
  user_id: string | null;
  binding: string;
  ciphertext: Uint8Array;
  nonce: Uint8Array;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
}

/** What is bound into the AEAD tag: a ciphertext copied to another row, or another space's row, won't open. */
export function secretAad(spaceId: string, id: string): string {
  return `secret:${spaceId}:${id}`;
}

function toRow(r: Raw): SecretRow {
  return {
    id: r.id,
    name: r.name,
    scope: r.scope,
    userId: r.user_id,
    binding: readJson(secretTools.secretBinding, r.binding, "secrets.binding"),
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastUsedAt: r.last_used_at,
  };
}

/**
 * The space and personal secrets in one space database (secrets.md §4). Values go in encrypted
 * and come out only through `reveal`, which only the delivery service calls.
 */
export class SecretStore {
  constructor(
    private readonly spaceId: string,
    private readonly db: Database,
    private readonly nodeKey: NodeKey,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /**
   * Moves every secret from one node key to another, in one transaction. A secret that already opens under
   * `to` is left alone, so an interrupted rotation can be run again.
   */
  rekey(from: Buffer, to: Buffer): number {
    let moved = 0;
    this.db.transaction(() => {
      for (const r of this.db.all<{ id: string; ciphertext: Uint8Array; nonce: Uint8Array }>(
        "select id, ciphertext, nonce from secrets",
      )) {
        const aad = secretAad(this.spaceId, r.id);
        const cipher = Buffer.from(r.ciphertext);
        const nonce = Buffer.from(r.nonce);
        try {
          open(cipher, nonce, to, aad);
          continue;
        } catch {
          // Still under the old key.
        }
        const sealed = seal(open(cipher, nonce, from, aad), to, aad);
        this.db.run("update secrets set ciphertext = ?, nonce = ? where id = ?", [
          sealed.ciphertext,
          sealed.nonce,
          r.id,
        ]);
        moved += 1;
      }
    });
    return moved;
  }

  list(): SecretRow[] {
    return this.db.all<Raw>("select * from secrets order by name, scope").map(toRow);
  }

  get(id: string): SecretRow | undefined {
    const r = this.db.get<Raw>("select * from secrets where id = ?", [id]);
    return r ? toRow(r) : undefined;
  }

  /** Creates the secret, or replaces the value and binding of the one with the same name and owner. */
  put(input: {
    name: string;
    scope: SecretScope;
    userId: string | null;
    binding: secretTools.SecretBinding;
    value: string;
    by: string;
  }): { row: SecretRow; replaced: boolean } {
    const now = this.clock().toISOString();
    const existing = this.db.get<{ id: string }>(
      "select id from secrets where name = ? and scope = ? and coalesce(user_id, '') = ?",
      [input.name, input.scope, input.userId ?? ""],
    );
    const id = existing?.id ?? newId("secret");
    const { ciphertext, nonce } = seal(input.value, keyOf(this.nodeKey), secretAad(this.spaceId, id));
    const binding = JSON.stringify(input.binding);
    if (existing) {
      this.db.run(
        "update secrets set mode = ?, binding = ?, ciphertext = ?, nonce = ?, updated_at = ? where id = ?",
        [input.binding.mode, binding, ciphertext, nonce, now, id],
      );
    } else {
      this.db.run(
        `insert into secrets (id, name, scope, user_id, mode, binding, ciphertext, nonce, created_by, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.name,
          input.scope,
          input.userId,
          input.binding.mode,
          binding,
          ciphertext,
          nonce,
          input.by,
          now,
          now,
        ],
      );
    }
    return { row: this.require(id), replaced: Boolean(existing) };
  }

  delete(id: string): void {
    this.db.run("delete from secrets where id = ?", [id]);
  }

  /** The plaintext. Only the delivery service may call this (secrets.md §3). */
  reveal(id: string): string {
    const r = this.db.get<Raw>("select * from secrets where id = ?", [id]);
    if (!r) throw new Error(`Secret ${id} no longer exists.`);
    return open(
      Buffer.from(r.ciphertext),
      Buffer.from(r.nonce),
      keyOf(this.nodeKey),
      secretAad(this.spaceId, id),
    );
  }

  touch(id: string): void {
    this.db.run("update secrets set last_used_at = ? where id = ?", [this.clock().toISOString(), id]);
  }

  private require(id: string): SecretRow {
    const row = this.get(id);
    if (!row) throw new Error(`Secret ${id} was not saved.`);
    return row;
  }
}

export interface EnvVarRow {
  name: string;
  value: string;
  scope: SecretScope;
  userId: string | null;
}

/** Plain variables in one space database (secrets.md §2). */
export class EnvVarStore {
  constructor(private readonly db: Database) {}

  list(): EnvVarRow[] {
    return this.db
      .all<{ name: string; value: string; scope: SecretScope; user_id: string | null }>(
        "select * from env_vars order by name, scope",
      )
      .map((r) => ({ name: r.name, value: r.value, scope: r.scope, userId: r.user_id }));
  }

  put(row: EnvVarRow): { replaced: boolean } {
    const existing = this.db.get(
      "select 1 as x from env_vars where name = ? and scope = ? and coalesce(user_id, '') = ?",
      [row.name, row.scope, row.userId ?? ""],
    );
    if (existing) {
      this.db.run(
        "update env_vars set value = ? where name = ? and scope = ? and coalesce(user_id, '') = ?",
        [row.value, row.name, row.scope, row.userId ?? ""],
      );
    } else {
      this.db.run("insert into env_vars (name, value, scope, user_id) values (?, ?, ?, ?)", [
        row.name,
        row.value,
        row.scope,
        row.userId,
      ]);
    }
    return { replaced: Boolean(existing) };
  }

  /** True when a row was removed. */
  delete(name: string, scope: SecretScope, userId: string | null): boolean {
    return (
      this.db.run("delete from env_vars where name = ? and scope = ? and coalesce(user_id, '') = ?", [
        name,
        scope,
        userId ?? "",
      ]).changes > 0
    );
  }
}

/** Opens the secret and variable stores of a space; the server passes the space contexts' database lookup. */
export class SpaceSecrets {
  constructor(
    private readonly dbFor: (spaceId: string) => Database,
    private readonly nodeKey: NodeKey,
    private readonly clock?: () => Date,
  ) {}

  secrets(spaceId: string): SecretStore {
    return new SecretStore(spaceId, this.dbFor(spaceId), this.nodeKey, this.clock);
  }

  vars(spaceId: string): EnvVarStore {
    return new EnvVarStore(this.dbFor(spaceId));
  }
}
