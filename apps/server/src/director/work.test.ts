import { expect, it } from "vitest";
import { Database } from "../storage/database.js";
import { directorWork } from "./work.js";

it("keeps idle jobs with live tasks or harness agents ahead of done work and includes the chosen model", () => {
  const db = Database.openMemory("space");
  try {
    const list = () => directorWork([{ id: "spc_web", name: "Website", kind: "sandbox", db }], "usr_sam", 20);
    for (const id of ["job_done", "job_task", "job_parent", "job_helper"]) {
      db.run(
        "insert into jobs (id,title,harness,model,owner_id,created_by,status,created_at,updated_at,origin) values (?,?, 'pi','Prism','usr_sam','{}','idle','now','now',?)",
        [id, id, JSON.stringify({ kind: "director", directorJobId: "job_director" })],
      );
    }
    db.run("update jobs set tasks=? where id='job_task'", [JSON.stringify([{ status: "running" }])]);
    db.run("update jobs set parent_job_id='job_parent',origin=?,status='running' where id='job_helper'", [
      JSON.stringify({ kind: "harness_subagent" }),
    ]);
    const jobs = list();
    expect(jobs.map((j) => j.background)).toEqual([true, true, false]);
    expect(jobs[2]).toMatchObject({ jobId: "job_done", model: "Prism" });
    db.run("update jobs set tasks=null,status='idle'");
    expect(list().every((j) => !j.background)).toBe(true);
  } finally {
    db.close();
  }
});
