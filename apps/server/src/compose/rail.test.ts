import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../storage/database.js";
import { openRequestsFor } from "./rail.js";

const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

function space(): Database {
  const db = Database.openMemory("space");
  open.push(db);
  const at = "2026-11-16T00:00:00.000Z";
  const job = (id: string, owner: string) =>
    db.run(
      `insert into jobs (id, harness, owner_id, created_by, status, created_at, updated_at)
       values (?, 'pi', ?, ?, 'waiting', ?, ?)`,
      [id, owner, owner, at, at],
    );
  const request = (id: string, jobId: string, forPerson: string | null = null) =>
    db.run(
      "insert into pending_requests (id, job_id, kind, for_person, created_at) values (?, ?, 'question', ?, ?)",
      [id, jobId, forPerson, at],
    );
  job("job_priya", "usr_priya");
  job("job_sam", "usr_sam");
  job("job_space", "space");
  for (const id of ["q_1", "q_2", "q_3", "q_4"]) request(id, "job_priya");
  request("q_5", "job_sam");
  request("q_6", "job_space");
  request("apr_1", "job_priya", "usr_sam");
  return db;
}

describe("the rail's count of requests a person may answer", () => {
  it("leaves another person's job out of an admin's count", () => {
    const db = space();
    // Sam's own question, the space's question, and the approval about Sam's own secrets; not Priya's four.
    expect(openRequestsFor(db, "usr_sam", true)).toBe(3);
    expect(openRequestsFor(db, "usr_priya", false)).toBe(4);
    expect(openRequestsFor(db, "usr_lee", false)).toBe(0);
    expect(openRequestsFor(db, "usr_lee", true)).toBe(1);
  });
});
