import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Hub } from "../stream/hub.js";
import { settle } from "../testing/fake-harness.js";
import { SpaceContexts, type SpaceContextsDeps } from "./space-contexts.js";

// Opening a space never waits for its one-time repairs (ticket #134): they run once the server says it is up, a
// space at a time, and a failing one is logged without holding up the others.

let dataDir: string | undefined;
let contexts: SpaceContexts | undefined;
afterEach(async () => {
  await contexts?.closeAll();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

const repaired = (spaceId: string) =>
  contexts?.get(spaceId).db.all<{ name: string }>("select name from startup_repairs") ?? [];

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i += 1) await settle();
}

it("runs the spaces' repairs after the server starts them, past a space whose repair fails", async () => {
  dataDir = mkdtempSync(join(tmpdir(), "tp-space-contexts-"));
  const lines: { line: string; level: string }[] = [];
  contexts = new SpaceContexts({
    dataDir,
    hub: new Hub(),
    adapters: () => new Map(),
    log: (line: string, level = "info") => lines.push({ line, level }),
  } as unknown as SpaceContextsDeps);

  contexts.get("spc_broken").db.exec("drop table startup_repairs");
  contexts.get("spc_fine");
  await settle();
  expect(repaired("spc_fine")).toEqual([]);
  expect(lines).toEqual([]);

  contexts.startRepairs();
  await until(() => repaired("spc_fine").length > 0);
  expect(repaired("spc_fine")).toEqual([{ name: "subagent_parents" }]);
  expect(lines).toContainEqual({
    line: expect.stringContaining(
      "Space spc_broken: a startup repair failed and runs again at the next start",
    ),
    level: "error",
  });

  // A space opened later has its repair too.
  contexts.get("spc_later");
  await until(() => repaired("spc_later").length > 0);
  expect(repaired("spc_later")).toEqual([{ name: "subagent_parents" }]);
});

it("does not reopen the database while a space is being released for a restore", async () => {
  dataDir = mkdtempSync(join(tmpdir(), "tp-space-release-"));
  contexts = new SpaceContexts({
    dataDir,
    hub: new Hub(),
    adapters: () => new Map(),
  } as unknown as SpaceContextsDeps);
  const original = contexts.get("spc_restoring");
  original.db.exec("create table release_probe (value text); insert into release_probe values ('preserved')");
  let finish!: () => void;
  const closing = new Promise<void>((resolve) => {
    finish = resolve;
  });
  vi.spyOn(original.jobs, "closeAll").mockReturnValueOnce(closing);
  const release = contexts.release("spc_restoring");
  expect(contexts.get("spc_restoring")).toBe(original);
  finish();
  await release;
  const reopened = contexts.get("spc_restoring");
  expect(reopened).not.toBe(original);
  expect(reopened.db.get("select value from release_probe")).toEqual({ value: "preserved" });
});
