import { expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import type { DirectorService } from "./service.js";
import { registerDirectorTools } from "./tools.js";
import { directorWork, needsHeartbeat } from "./work.js";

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

it("ranks remote requests before applying the limit and identifies unavailable nodes", async () => {
  const principal = session("usr_sam");
  const registry = new ToolRegistry(
    new Broker(new FakeFacts().person("usr_sam", "admin")),
    new MemoryAudit(),
  );
  const local = {
    jobId: "job_local",
    spaceId: "spc_studio",
    spaceName: "Studio",
    title: null,
    status: "running" as const,
    harness: "pi",
    model: null,
    background: false,
    createdAt: "2026-10-25",
    updatedAt: "2026-10-26",
    waiting: [],
    lastMessage: null,
  };
  const remote = {
    ...local,
    jobId: "job_remote",
    spaceId: "spc_review",
    status: "waiting",
    updatedAt: "2026-10-25",
  };
  registerDirectorTools(
    registry,
    { settings: () => undefined } as unknown as DirectorService,
    () => [local],
    async (req) => {
      expect(req.principal).toEqual(principal);
      if ((req.input as { nodeId: string }).nodeId === "node_offline") throw new Error("Disconnected");
      return { items: [remote], delegateJobDecisions: true };
    },
    () => ["node_linux", "node_offline"],
  );
  await expect(registry.call({ principal, tool: "director.work", input: { limit: 1 } })).resolves.toEqual({
    items: [remote],
    delegateJobDecisions: false,
    unavailableNodes: ["node_offline"],
  });
});

it("wakes for remote tasks, waiting work and fresh completions only", () => {
  const since = Date.parse("2026-10-10T10:00:00Z");
  const idle = {
    status: "idle" as const,
    background: false,
    updatedAt: new Date(since - 1000).toISOString(),
  };
  expect(needsHeartbeat(undefined, since)).toBe(false);
  expect(needsHeartbeat(idle, since)).toBe(false);
  expect(needsHeartbeat({ ...idle, background: true }, since)).toBe(true);
  expect(needsHeartbeat({ ...idle, status: "waiting" }, since)).toBe(true);
  expect(needsHeartbeat({ ...idle, updatedAt: new Date(since + 1).toISOString() }, since)).toBe(true);
});
