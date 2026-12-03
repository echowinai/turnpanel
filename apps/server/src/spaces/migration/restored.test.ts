import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Database } from "../../storage/database.js";
import { RestoredSpaces, type RestoredSpacesDeps } from "./restored.js";

it("opens the restored database after an observer reacquires a context during folder removal", async () => {
  const root = mkdtempSync(join(tmpdir(), "tp-restore-context-"));
  const dir = join(root, "live");
  const from = join(root, "snapshot");
  mkdirSync(dir);
  mkdirSync(from);
  const snapshot = Database.open(join(from, "space.db"), { kind: "space" });
  snapshot.exec("create table restore_probe (value text); insert into restore_probe values ('saved')");
  snapshot.close();
  let cached: Database | undefined;
  const open = () => (cached ??= Database.open(join(dir, "space.db"), { kind: "space" }));
  const deps = {
    store: { require: () => ({ id: "spc_restoring" }) },
    layout: { dir: () => dir },
    release: async () => {
      cached?.close();
      cached = undefined;
    },
    removeTree: async () => {
      // An observer opens the old path while the asynchronous removal is still in flight.
      open();
      await rm(dir, { recursive: true, force: true });
    },
    spaceDb: open,
    automationsSync: () => {},
    bringUp: async () => {},
    envChanged: () => {},
  } as unknown as RestoredSpacesDeps;
  try {
    await new RestoredSpaces(deps).importInPlace({
      from,
      spaceId: "spc_restoring",
      by: "usr_owner",
      source: {} as never,
      mark: {} as never,
    });
    expect(open().get("select value from restore_probe")).toEqual({ value: "saved" });
  } finally {
    cached?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
