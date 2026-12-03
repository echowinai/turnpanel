import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { webhookAad } from "../automations/service.js";
import { Database } from "../storage/database.js";
import { open, seal } from "./cipher.js";
import type { NodeKeyStore } from "./node-key-store.js";
import { rotateNodeKey } from "./rotation.js";
import { SecretStore, secretAad } from "./store.js";
import { loadOrCreateWorkspaceDataKey, unwrap } from "./workspace-key.js";

/** A key store in memory that records what rotation did to it. */
function memoryKeyStore(current: Buffer) {
  const state = { current, next: undefined as Buffer | undefined, order: [] as string[] };
  const store: NodeKeyStore = {
    async pending() {
      return state.next;
    },
    async stage(key) {
      state.order.push("stage");
      state.next = key;
    },
    async promote(key) {
      state.order.push("promote");
      state.current = key;
      state.next = undefined;
    },
    async clearPending() {
      state.next = undefined;
    },
  };
  return { state, store };
}

function setup() {
  const oldKey = randomBytes(32);
  const cluster = Database.openMemory("cluster");
  cluster.run(
    "insert into nodes (id, name, public_key, cert_fingerprint, platform, arch, capabilities, joined_at) values ('node_a', 'A', 'k', 'f', 'linux', 'x64', '{}', 'x')",
  );
  const dataKey = loadOrCreateWorkspaceDataKey(cluster, "node_a", oldKey);
  const spaceDb = Database.openMemory("space");
  const secrets = new SecretStore("spc_1", spaceDb, oldKey);
  secrets.put({
    name: "API_TOKEN",
    scope: "space",
    userId: null,
    binding: { mode: "env", env: "API_TOKEN" } as never,
    value: "s3cret-one",
    by: "usr_sam",
  });
  secrets.put({
    name: "OTHER",
    scope: "space",
    userId: null,
    binding: { mode: "env", env: "OTHER" } as never,
    value: "s3cret-two",
    by: "usr_sam",
  });
  spaceDb.run(
    "insert into automations (id, file, definition_hash, valid, enabled, created_at) values ('aut_1', 'a.toml', 'h', 1, 1, 'x')",
  );
  const hook = seal("tp_hook_abc", oldKey, webhookAad("spc_1", "aut_1"));
  spaceDb.run(
    "update automations set webhook_secret_hash = 'h', webhook_secret_ciphertext = ?, webhook_secret_nonce = ? where id = 'aut_1'",
    [hook.ciphertext, hook.nonce],
  );
  return { oldKey, cluster, dataKey, spaceDb };
}

function deps(s: ReturnType<typeof setup>, keys: ReturnType<typeof memoryKeyStore>, holder: { key: Buffer }) {
  return {
    keyStore: keys.store,
    holder: { get: () => holder.key, set: (k: Buffer) => (holder.key = k) },
    nodeId: "node_a",
    cluster: s.cluster,
    spaces: () => [
      {
        spaceId: "spc_1",
        db: s.spaceDb,
        rekeySecrets: (from: Buffer, to: Buffer) => new SecretStore("spc_1", s.spaceDb, to).rekey(from, to),
      },
    ],
    audit: () => undefined,
  };
}

describe("rotating the node key", () => {
  it("re-encrypts every secret under a new key, stages it first, and ends with only the new key", async () => {
    const s = setup();
    const keys = memoryKeyStore(s.oldKey);
    const holder = { key: s.oldKey };
    const result = await rotateNodeKey(deps(s, keys, holder));
    expect(result).toMatchObject({
      spaceSecrets: 2,
      webhookSecrets: 1,
      dataKeyWrapped: true,
      resumed: false,
    });
    expect(keys.state.order).toEqual(["stage", "promote"]);
    expect(keys.state.next).toBeUndefined();
    const fresh = keys.state.current;
    expect(fresh.equals(s.oldKey)).toBe(false);
    expect(holder.key.equals(fresh)).toBe(true);

    // Everything opens with the new key and nothing with the old.
    const store = new SecretStore("spc_1", s.spaceDb, fresh);
    for (const row of store.list()) {
      const raw = s.spaceDb.get<{ ciphertext: Uint8Array; nonce: Uint8Array }>(
        "select ciphertext, nonce from secrets where id = ?",
        [row.id],
      ) as { ciphertext: Uint8Array; nonce: Uint8Array };
      expect(() =>
        open(Buffer.from(raw.ciphertext), Buffer.from(raw.nonce), fresh, secretAad("spc_1", row.id)),
      ).not.toThrow();
      expect(() =>
        open(Buffer.from(raw.ciphertext), Buffer.from(raw.nonce), s.oldKey, secretAad("spc_1", row.id)),
      ).toThrow();
    }
    const hook = s.spaceDb.get<{ c: Uint8Array; n: Uint8Array }>(
      "select webhook_secret_ciphertext as c, webhook_secret_nonce as n from automations where id = 'aut_1'",
    ) as { c: Uint8Array; n: Uint8Array };
    expect(open(Buffer.from(hook.c), Buffer.from(hook.n), fresh, webhookAad("spc_1", "aut_1"))).toBe(
      "tp_hook_abc",
    );
    const wrapped = Buffer.from(
      (
        s.cluster.get<{ wrapped_data_key: Uint8Array }>(
          "select wrapped_data_key from node_keys where node_id = 'node_a'",
        ) as { wrapped_data_key: Uint8Array }
      ).wrapped_data_key,
    );
    const dataKey = unwrap(
      { nonce: wrapped.subarray(0, 12), wrapped: wrapped.subarray(12) },
      fresh,
      "node_a",
    );
    expect(dataKey.equals(s.dataKey)).toBe(true);
  });

  it("finishes a rotation that was cut short, whichever rows had moved", async () => {
    const s = setup();
    const next = randomBytes(32);
    // The first run staged the new key and moved one secret before it stopped.
    const first = s.spaceDb.get<{ id: string }>("select id from secrets order by id limit 1") as {
      id: string;
    };
    const moved = new SecretStore("spc_1", s.spaceDb, next);
    const row = s.spaceDb.get<{ ciphertext: Uint8Array; nonce: Uint8Array }>(
      "select ciphertext, nonce from secrets where id = ?",
      [first.id],
    ) as { ciphertext: Uint8Array; nonce: Uint8Array };
    const resealed = seal(
      open(Buffer.from(row.ciphertext), Buffer.from(row.nonce), s.oldKey, secretAad("spc_1", first.id)),
      next,
      secretAad("spc_1", first.id),
    );
    s.spaceDb.run("update secrets set ciphertext = ?, nonce = ? where id = ?", [
      resealed.ciphertext,
      resealed.nonce,
      first.id,
    ]);
    expect(moved.list()).toHaveLength(2);

    const keys = memoryKeyStore(s.oldKey);
    keys.state.next = next;
    const holder = { key: s.oldKey };
    const result = await rotateNodeKey(deps(s, keys, holder));
    expect(result).toMatchObject({ spaceSecrets: 1, resumed: true });
    expect(keys.state.current.equals(next)).toBe(true);
    for (const id of s.spaceDb.all<{ id: string }>("select id from secrets").map((r) => r.id)) {
      const raw = s.spaceDb.get<{ ciphertext: Uint8Array; nonce: Uint8Array }>(
        "select ciphertext, nonce from secrets where id = ?",
        [id],
      ) as { ciphertext: Uint8Array; nonce: Uint8Array };
      expect(() =>
        open(Buffer.from(raw.ciphertext), Buffer.from(raw.nonce), next, secretAad("spc_1", id)),
      ).not.toThrow();
    }
  });

  it("only clears the staged copy when an earlier run had already made the new key the key", async () => {
    const s = setup();
    const keys = memoryKeyStore(s.oldKey);
    keys.state.next = s.oldKey;
    const result = await rotateNodeKey(deps(s, keys, { key: s.oldKey }));
    expect(result).toMatchObject({ spaceSecrets: 0, resumed: true });
    expect(keys.state.next).toBeUndefined();
  });
});
