import { randomBytes } from "node:crypto";
import { ApiError } from "@turnpanel/api";
import { open, seal } from "./cipher.js";

export interface WrappedKey {
  wrapped: Buffer;
  nonce: Buffer;
}

/** A new 256-bit workspace data key, made once by the first node (data-schemas.md §5). */
export function generateDataKey(): Buffer {
  return randomBytes(32);
}

function aadFor(nodeId: string): string {
  return `workspace-data-key:${nodeId}`;
}

// data-schemas.md §5 says the data key is wrapped "for each node's key". For now
// that key is the node's secret key, the one thing every node already holds
// outside the data folder. If nodes later get their own wrapping keypair, only
// this file changes. The node id in the AAD stops one node's wrapping being
// stored as another's.
export function wrapForNode(dataKey: Buffer, nodeSecretKey: Buffer, nodeId: string): WrappedKey {
  const { ciphertext, nonce } = seal(dataKey.toString("base64"), nodeSecretKey, aadFor(nodeId));
  return { wrapped: ciphertext, nonce };
}

export function unwrap(wrapped: WrappedKey, nodeSecretKey: Buffer, nodeId: string): Buffer {
  const text = open(wrapped.wrapped, wrapped.nonce, nodeSecretKey, aadFor(nodeId));
  return Buffer.from(text, "base64");
}

/** The minimal database surface the bootstrap needs, so this file doesn't depend on the storage layer. */
interface KeyRows {
  get<T>(sql: string, params?: readonly (string | Uint8Array)[]): T | undefined;
  run(sql: string, params?: readonly (string | Uint8Array)[]): unknown;
}

const NONCE_BYTES = 12;

/**
 * Gives this node the workspace data key: reads and unwraps its `node_keys` row, or, on the first
 * node of a workspace, makes the key and stores it wrapped. A node joining an existing workspace
 * gets its wrapping from the node that admits it (cluster.md), so a missing row there is an error
 * rather than a reason to make a second, different key. Call it after the node's row exists.
 */
export function loadOrCreateWorkspaceDataKey(db: KeyRows, nodeId: string, nodeSecretKey: Buffer): Buffer {
  const mine = db.get<{ wrapped_data_key: Uint8Array }>(
    "select wrapped_data_key from node_keys where node_id = ?",
    [nodeId],
  );
  if (mine) {
    const packed = Buffer.from(mine.wrapped_data_key);
    return unwrap(
      { nonce: packed.subarray(0, NONCE_BYTES), wrapped: packed.subarray(NONCE_BYTES) },
      nodeSecretKey,
      nodeId,
    );
  }
  const others = db.get<{ n: number }>("select count(*) as n from node_keys");
  if (others && others.n > 0) {
    throw new ApiError(
      "unavailable",
      "This node has no copy of the organization data key yet. Join it to the organization again from an existing node.",
    );
  }
  const dataKey = generateDataKey();
  const { wrapped, nonce } = wrapForNode(dataKey, nodeSecretKey, nodeId);
  db.run("insert into node_keys (node_id, wrapped_data_key) values (?, ?)", [
    nodeId,
    Buffer.concat([nonce, wrapped]),
  ]);
  return dataKey;
}
