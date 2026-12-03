import { createHash } from "node:crypto";
import { arch, platform } from "node:os";
import { newId } from "@turnpanel/api";
import type { Database } from "../storage/database.js";
import type { NodeIdentity } from "./node-identity.js";

/** What an organization is called until someone names it (identity.md section 6): pages then say TurnPanel instead. */
export const UNNAMED_ORGANIZATION = "Organization";

export interface BootstrapResult {
  workspaceId: string;
  superSpaceId: string;
  /** The hash the node's audit chain starts from (audit.md §5). */
  joinRecordHash: string;
  firstStart: boolean;
}

/**
 * Makes sure the directory knows this workspace, this node and its Super
 * Space. Runs at every start; only the first creates rows, and a later start
 * writes only what actually changed, so a node in a cluster does not send a
 * directory change on every restart. A witness has no Super Space (cluster.md
 * section 2), so none is made for it. The writes go through the cluster
 * database like any other, which replicates them once a second node exists.
 */
export function bootstrapNode(
  db: Database,
  node: NodeIdentity,
  opts: { workspaceName?: string; vms: boolean; containers?: boolean; clock?: () => Date },
): BootstrapResult {
  const now = (opts.clock ?? (() => new Date()))().toISOString();
  return db.transaction(() => {
    let workspace = db.get<{ id: string }>("select id from workspace limit 1");
    const firstStart = !workspace;
    if (!workspace) {
      workspace = { id: newId("workspace") };
      db.run("insert into workspace (id, name, created_at) values (?, ?, ?)", [
        workspace.id,
        opts.workspaceName ?? UNNAMED_ORGANIZATION,
        now,
      ]);
    }

    const existing = db.get<{
      id: string;
      joined_at: string;
      removed_at: string | null;
      name: string;
      platform: string;
      arch: string;
      capabilities: string;
      witness: number;
    }>(
      "select id, joined_at, removed_at, name, platform, arch, capabilities, witness from nodes where id = ?",
      [node.id],
    );
    if (existing?.removed_at) {
      throw new Error(
        `This node (${node.name}) was removed from the organization on ${existing.removed_at} and can't rejoin with the same key.`,
      );
    }
    const containers = opts.containers ?? false;
    const capabilities = JSON.stringify({ vm: opts.vms, container: containers, gpu: false, public: false });
    const fingerprint = createHash("sha256").update(node.publicKeyText).digest("hex");
    if (existing) {
      // Capabilities as stored may carry the public flag an admin set; keep every flag but the one this start knows.
      const stored = JSON.parse(existing.capabilities) as Record<string, unknown>;
      const merged = JSON.stringify({ ...stored, vm: opts.vms, container: containers });
      if (
        existing.name !== node.name ||
        existing.platform !== platform() ||
        existing.arch !== arch() ||
        existing.capabilities !== merged
      ) {
        db.run("update nodes set name = ?, platform = ?, arch = ?, capabilities = ? where id = ?", [
          node.name,
          platform(),
          arch(),
          merged,
          node.id,
        ]);
      }
    } else {
      db.run(
        "insert into nodes (id, name, public_key, cert_fingerprint, platform, arch, capabilities, voter, joined_at) values (?, ?, ?, ?, ?, ?, ?, 1, ?)",
        [node.id, node.name, node.publicKeyText, fingerprint, platform(), arch(), capabilities, now],
      );
    }
    const joinedAt = existing?.joined_at ?? now;

    let superSpace = db.get<{ id: string }>(
      "select id from spaces where kind = 'super' and home_node_id = ?",
      [node.id],
    );
    if (!superSpace && existing?.witness) {
      // A witness holds the directory and runs nothing.
      superSpace = { id: "" };
    } else if (!superSpace) {
      superSpace = { id: newId("space") };
      db.run(
        "insert into spaces (id, name, kind, home_node_id, resources, network_policy, created_at) values (?, ?, 'super', ?, ?, ?, ?)",
        [
          superSpace.id,
          "Computer",
          node.id,
          JSON.stringify({ vcpus: 1, memoryMiB: 1024, diskGiB: 1 }),
          JSON.stringify({ mode: "open", extraPorts: [] }),
          now,
        ],
      );
    }

    const joinRecordHash = createHash("sha256")
      .update(`${workspace.id}\n${node.id}\n${node.publicKeyText}\n${joinedAt}`)
      .digest("hex");
    return { workspaceId: workspace.id, superSpaceId: superSpace.id, joinRecordHash, firstStart };
  });
}
