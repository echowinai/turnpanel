import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { auditEvent } from "@turnpanel/api/audit";

import { inspectTail } from "./recovery.js";
import { readSegmentLines, segmentFile } from "./segments.js";
import type { Request, Response } from "./small-scans.js";
import type { Segment } from "./snapshot.js";
import { type VerifyOptions, verifyLog } from "./verify.js";

export type Repair = { token: string; dir: string; files: Segment[]; seq: number };
export type Task =
  | { recover: { file: string; nodeId: string } }
  | { verify: VerifyOptions }
  | { repair: Repair };

// Reinsert the snapshot prefix in short transactions. Live inserts have higher
// sequence numbers. A persistent dirty bit hides partial work even after a crash.
async function rebuild({ token, dir, files, seq }: Repair) {
  // Verification and writer recovery only need the audit schema.
  const { AuditIndex } = await import("./index-db.js");
  const db = new DatabaseSync(join(dir, "index.sqlite"), { timeout: 5000 });
  try {
    // Only the rebuildable prefix is written on this connection. Keep the
    // writer's own durability settings, including identity snapshots, unchanged.
    db.exec("PRAGMA synchronous=NORMAL");
    const index = new AuditIndex(db);

    const owner = db.prepare("SELECT 1 FROM audit_repair WHERE token=?");
    function batch(fn: () => void) {
      db.exec("BEGIN IMMEDIATE");
      try {
        if (!owner.get(token)) throw new Error("Audit repair superseded");
        fn();
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
    // The insert trigger advances head atomically with each live append.
    for (const range of ["seq>(SELECT head FROM audit_repair)", "seq<1"]) {
      const trim = db.prepare(`DELETE FROM audit_events WHERE seq IN
        (SELECT seq FROM audit_events WHERE ${range} LIMIT 128)`);
      let more = true;
      while (more)
        batch(() => {
          more = !!trim.run().changes;
        });
    }
    let expected = 1;
    for (const file of files) {
      if (!file.data) throw new Error("Missing audit segment");
      const rows: Parameters<typeof index.insert>[] = [];
      const commit = () => {
        batch(() => {
          for (const row of rows) index.insert(...row);
        });
        rows.length = 0;
      };
      for (const line of readSegmentLines(segmentFile(dir, file.name), file.size)) {
        const event = auditEvent.parse(JSON.parse(line.text));
        if (!line.complete || event.seq !== expected++ || event.seq > seq)
          throw new Error("Inconsistent audit index source");
        rows.push([event, file.name, line.offset]);
        if (rows.length === 64 || line.text.length > 65536) commit();
      }
      if (rows.length) commit();
    }
    if (expected !== seq + 1) throw new Error("Incomplete audit index");
    return true;
  } finally {
    db.close();
  }
}

if (workerData === null) {
  parentPort?.on("message", ({ id, verify }: Request) => {
    const send = (message: Response) => parentPort?.postMessage(message);
    try {
      const result = verifyLog(verify, (events) => send({ id, events }), true);
      send({ id, result });
    } catch {
      send({ id, failed: true });
    }
  });
} else {
  const task: Task = workerData;
  const result =
    "recover" in task
      ? inspectTail(task.recover.file, task.recover.nodeId)
      : "verify" in task
        ? verifyLog(task.verify, (events) => parentPort?.postMessage({ events }))
        : await rebuild(task.repair);
  parentPort?.postMessage({ result });
}
