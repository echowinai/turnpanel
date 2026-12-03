import { timingSafeEqual } from "node:crypto";
import { webhookAad } from "../automations/service.js";
import type { Database } from "../storage/database.js";
import { open, seal } from "./cipher.js";
import { generateNodeSecretKey } from "./node-key.js";
import type { NodeKeyStore } from "./node-key-store.js";
import { unwrap, wrapForNode } from "./workspace-key.js";

/**
 * Rotating the node secret key (secrets.md section 4). The node key encrypts each space's secrets and
 * automation webhook secrets, wraps the workspace data key for this node, and seeds the keys derived for
 * cookies and job tokens. Rotation:
 *
 * 1. stages a new key beside the old one (the old one is still the key);
 * 2. re-encrypts everything under it, synchronously, so nothing else in the server runs in between and
 *    a row that already opens under the new key is left alone, which lets a rotation that was cut short run again;
 * 3. switches the running stores to the new key, and only then makes it the key and drops the old one.
 *
 * What is derived from the key (sign-in cookies, job tokens) changes at the next start: people sign in again
 * and running jobs get new tokens then.
 */

export interface RotationDeps {
  keyStore: NodeKeyStore;
  /** The key the stores read through; `set` switches them all at once. */
  holder: { get(): Buffer; set(key: Buffer): void };
  nodeId: string;
  /** The directory database, for this node's wrapped copy of the workspace data key. */
  cluster: Database;
  /** Every space database on this node, and the id it belongs to. */
  spaces(): { spaceId: string; db: Database; rekeySecrets(from: Buffer, to: Buffer): number }[];
  /** Records the rotation in the audit log. */
  audit(details: Record<string, unknown>): void;
}

export interface RotationResult {
  spaceSecrets: number;
  webhookSecrets: number;
  /** Whether this node's wrapped copy of the workspace data key was re-wrapped. */
  dataKeyWrapped: boolean;
  /** True when this finished a rotation that an earlier run had started. */
  resumed: boolean;
}

function sameKey(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

function rekeyWebhooks(spaceId: string, db: Database, from: Buffer, to: Buffer): number {
  let moved = 0;
  db.transaction(() => {
    for (const r of db.all<{ id: string; ciphertext: Uint8Array; nonce: Uint8Array }>(
      "select id, webhook_secret_ciphertext as ciphertext, webhook_secret_nonce as nonce from automations where webhook_secret_ciphertext is not null",
    )) {
      const aad = webhookAad(spaceId, r.id);
      const cipher = Buffer.from(r.ciphertext);
      const nonce = Buffer.from(r.nonce);
      try {
        open(cipher, nonce, to, aad);
        continue;
      } catch {
        // Still under the old key.
      }
      const sealed = seal(open(cipher, nonce, from, aad), to, aad);
      db.run("update automations set webhook_secret_ciphertext = ?, webhook_secret_nonce = ? where id = ?", [
        sealed.ciphertext,
        sealed.nonce,
        r.id,
      ]);
      moved += 1;
    }
  });
  return moved;
}

function rewrapDataKey(cluster: Database, nodeId: string, from: Buffer, to: Buffer): boolean {
  const row = cluster.get<{ wrapped_data_key: Uint8Array }>(
    "select wrapped_data_key from node_keys where node_id = ?",
    [nodeId],
  );
  if (!row) return false;
  const packed = Buffer.from(row.wrapped_data_key);
  const parts = { nonce: packed.subarray(0, 12), wrapped: packed.subarray(12) };
  let dataKey: Buffer;
  try {
    unwrap(parts, to, nodeId);
    return false;
  } catch {
    dataKey = unwrap(parts, from, nodeId);
  }
  const wrapped = wrapForNode(dataKey, to, nodeId);
  cluster.run("update node_keys set wrapped_data_key = ? where node_id = ?", [
    Buffer.concat([wrapped.nonce, wrapped.wrapped]),
    nodeId,
  ]);
  return true;
}

/** Rotates the key, or finishes a rotation that was started and cut short. */
export async function rotateNodeKey(deps: RotationDeps): Promise<RotationResult> {
  const from = deps.holder.get();
  const staged = await deps.keyStore.pending();
  const resumed = staged !== undefined;
  const to = staged ?? generateNodeSecretKey();
  if (staged && sameKey(staged, from)) {
    // The previous run got as far as making the new key the key; only its staged copy is left.
    await deps.keyStore.clearPending();
    return { spaceSecrets: 0, webhookSecrets: 0, dataKeyWrapped: false, resumed: true };
  }
  if (!staged) await deps.keyStore.stage(to);

  // No await from here to the switch: nothing else in the server runs while rows are moving.
  let spaceSecrets = 0;
  let webhookSecrets = 0;
  let dataKeyWrapped = false;
  deps.cluster.transaction(() => {
    dataKeyWrapped = rewrapDataKey(deps.cluster, deps.nodeId, from, to);
  });
  for (const space of deps.spaces()) {
    spaceSecrets += space.rekeySecrets(from, to);
    webhookSecrets += rekeyWebhooks(space.spaceId, space.db, from, to);
  }
  deps.holder.set(to);

  await deps.keyStore.promote(to);
  deps.audit({ spaceSecrets, webhookSecrets, dataKeyWrapped, resumed });
  return { spaceSecrets, webhookSecrets, dataKeyWrapped, resumed };
}
