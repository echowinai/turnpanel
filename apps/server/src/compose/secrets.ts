import type { AuditRecordInput } from "@turnpanel/api";
import type { DraftRedactor } from "../jobs/event-store.js";
import { SecretDelivery } from "../secrets/delivery.js";
import { PersonSecrets } from "../secrets/person-secrets.js";
import { createRedactor } from "../secrets/redact.js";
import { SpaceSecrets } from "../secrets/store.js";
import { loadOrCreateWorkspaceDataKey } from "../secrets/workspace-key.js";
import { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import type { Database } from "../storage/database.js";

export interface SecretsParts {
  workspaceSecrets: WorkspaceSecrets;
  spaceSecrets: SpaceSecrets;
  /** Each person's secrets for every space (secrets.md §1). */
  personSecrets: PersonSecrets;
  delivery: SecretDelivery;
  /** The workspace data key as this node holds it now; a node that joined a cluster swaps it for the workspace's. */
  dataKey: { get(): Buffer; set(key: Buffer): void };
  /** The node secret key as the stores read it; rotation swaps it (secrets/rotation.ts). */
  nodeKey: { get(): Buffer; set(key: Buffer): void };
  /** What a job's events are redacted with, from the values delivered to it. */
  redactorFor(
    values: { name: string; value: string }[],
    current?: () => { name: string; value: string }[],
  ): DraftRedactor;
}

/** The secret stores, the workspace data key and delivery (secrets.md). */
export function composeSecrets(o: {
  cluster: Database;
  nodeId: string;
  secretKey: Buffer;
  audit: { record(input: AuditRecordInput): unknown };
  /** Opens a space's database; looked up late because the space contexts are built after this. */
  spaceDb(spaceId: string): Database;
}): SecretsParts {
  let dataKey = loadOrCreateWorkspaceDataKey(o.cluster, o.nodeId, o.secretKey);
  const workspaceSecrets = new WorkspaceSecrets(o.cluster, () => dataKey);
  let nodeKey = o.secretKey;
  const spaceSecrets = new SpaceSecrets(o.spaceDb, () => nodeKey);
  const personSecrets = new PersonSecrets(o.cluster, () => dataKey);
  const delivery = new SecretDelivery({
    stores: spaceSecrets,
    workspace: workspaceSecrets,
    person: personSecrets,
    nodeKey: () => nodeKey,
    audit: o.audit,
  });
  return {
    workspaceSecrets,
    spaceSecrets,
    personSecrets,
    delivery,
    nodeKey: {
      get: () => nodeKey,
      set: (key) => {
        nodeKey = key;
      },
    },
    dataKey: {
      get: () => dataKey,
      set: (key) => {
        dataKey = key;
      },
    },
    redactorFor: (values, current) => {
      const redactor = createRedactor(values);
      return {
        redact: (draft) => {
          const r = (current ? createRedactor([...values, ...current()]) : redactor).redact(draft);
          return { draft: r.value, redacted: r.redacted };
        },
      };
    },
  };
}
