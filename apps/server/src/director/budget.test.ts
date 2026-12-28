import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../storage/database.js";
import { directorSpentUsd } from "./budget.js";

const PERSON = "usr_avery";
const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function space() {
  const db = Database.openMemory("space");
  databases.push(db);
  return db;
}

function addJob(db: Database, id: string, owner: string, origin?: unknown) {
  db.run(
    "insert into jobs (id, title, harness, owner_id, created_by, status, created_at, updated_at, origin) values (?, ?, 'pi', ?, '{}', 'idle', 'now', 'now', ?)",
    [id, id, owner, origin ? JSON.stringify(origin) : null],
  );
}

let n = 0;
function addUsage(db: Database, job: string, root: string, cost: number, at = "2026-12-05T00:00:00.000Z") {
  n += 1;
  db.run(
    "insert into usage_records (event_id, at, job, dimensions, tokens, price, costs, cost, savings, unpriced, gaps) values (?, ?, ?, ?, '{}', null, '{}', ?, 0, 0, 0)",
    [`evt_${n}`, at, job, JSON.stringify({ root }), cost],
  );
}

describe("directorSpentUsd", () => {
  it("counts the Director space and the work it started this month, nothing else", () => {
    const director = space();
    addJob(director, "job_director", PERSON);
    addUsage(director, "job_director", "job_director", 1.5);
    addUsage(director, "job_director", "job_director", 9, "2026-11-30T23:00:00.000Z");

    const work = space();
    addJob(work, "job_started", PERSON, { kind: "director", directorJobId: "job_director" });
    addJob(work, "job_child", PERSON);
    addJob(work, "job_mine", PERSON);
    addJob(work, "job_theirs", "usr_blake", { kind: "director", directorJobId: "job_other" });
    addUsage(work, "job_started", "job_started", 2);
    addUsage(work, "job_child", "job_started", 0.25);
    addUsage(work, "job_mine", "job_mine", 4);
    addUsage(work, "job_theirs", "job_theirs", 8);

    const someoneElses = space();
    addUsage(someoneElses, "job_x", "job_x", 100);

    const spent = directorSpentUsd(
      [
        { id: "spc_director", kind: "director", ownerPersonId: PERSON, db: director },
        { id: "spc_work", kind: "regular", ownerPersonId: null, db: work },
        { id: "spc_blake", kind: "director", ownerPersonId: "usr_blake", db: someoneElses },
      ],
      PERSON,
      new Date("2026-12-01T00:00:00.000Z"),
    );
    expect(spent).toBe(3.75);
  });
});
