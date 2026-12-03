import { newId, secretTools } from "@turnpanel/api";
import { type Database, readJson } from "../storage/database.js";
import { open, seal } from "./cipher.js";

/** A person's secret for every space (secrets.md §1, "Personal, workspace-wide"). Never its value. */
export interface PersonSecretRow {
  id: string;
  personId: string;
  name: string;
  binding: secretTools.SecretBinding;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
}

interface Raw {
  id: string;
  person_id: string;
  name: string;
  binding: string;
  ciphertext: Uint8Array;
  nonce: Uint8Array;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
}

const aad = (id: string) => `person-secret:${id}`;

function toRow(r: Raw): PersonSecretRow {
  return {
    id: r.id,
    personId: r.person_id,
    name: r.name,
    binding: readJson(secretTools.secretBinding, r.binding, "person_secrets.binding"),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastUsedAt: r.last_used_at,
  };
}

/**
 * Personal secrets that apply in every space, in the cluster directory under the workspace data key (data-schemas.md
 * §5), so every node can deliver them. Values come out only through `reveal`, which only delivery calls.
 */
export class PersonSecrets {
  private readonly keyOf: () => Buffer;

  constructor(
    private readonly db: Database,
    dataKey: Buffer | (() => Buffer),
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.keyOf = typeof dataKey === "function" ? dataKey : () => dataKey;
  }

  list(personId: string): PersonSecretRow[] {
    return this.db
      .all<Raw>("select * from person_secrets where person_id = ? order by name", [personId])
      .map(toRow);
  }

  get(id: string): PersonSecretRow | undefined {
    const r = this.db.get<Raw>("select * from person_secrets where id = ?", [id]);
    return r ? toRow(r) : undefined;
  }

  /** Creates the person's secret, or replaces the value and binding of theirs with the same name. */
  put(input: { personId: string; name: string; value: string; binding: secretTools.SecretBinding }): {
    row: PersonSecretRow;
    replaced: boolean;
  } {
    const now = this.clock().toISOString();
    const existing = this.db.get<{ id: string }>(
      "select id from person_secrets where person_id = ? and name = ?",
      [input.personId, input.name],
    );
    const id = existing?.id ?? newId("secret");
    const { ciphertext, nonce } = seal(input.value, this.keyOf(), aad(id));
    const binding = JSON.stringify(input.binding);
    if (existing) {
      this.db.run(
        "update person_secrets set mode = ?, binding = ?, ciphertext = ?, nonce = ?, updated_at = ? where id = ?",
        [input.binding.mode, binding, ciphertext, nonce, now, id],
      );
    } else {
      this.db.run(
        `insert into person_secrets (id, person_id, name, mode, binding, ciphertext, nonce, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, input.personId, input.name, input.binding.mode, binding, ciphertext, nonce, now, now],
      );
    }
    const row = this.get(id);
    if (!row) throw new Error(`Secret ${input.name} was not saved.`);
    return { row, replaced: Boolean(existing) };
  }

  delete(id: string): void {
    this.db.run("delete from person_secrets where id = ?", [id]);
  }

  /** The plaintext. Only the delivery service may call this (secrets.md §3). */
  reveal(id: string): string {
    const r = this.db.get<Raw>("select * from person_secrets where id = ?", [id]);
    if (!r) throw new Error(`Secret ${id} no longer exists.`);
    return open(Buffer.from(r.ciphertext), Buffer.from(r.nonce), this.keyOf(), aad(id));
  }

  touch(id: string): void {
    this.db.run("update person_secrets set last_used_at = ? where id = ?", [this.clock().toISOString(), id]);
  }
}
