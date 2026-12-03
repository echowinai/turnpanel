import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { type AutomationParts, composeAutomations } from "./automations.js";

/**
 * One space's automations against its database closing under them, as a restore replacing the space does
 * (backups.md section 7.3): the folder watcher must not throw out of its event handler (that ends the server), a
 * service whose database was closed starts again on the one open now, and `hold` keeps them stopped meanwhile.
 */

const SPACE = "spc_harbour";
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));

let dir = "";
let db: Database;
let parts: AutomationParts | undefined;
const logged: string[] = [];

function compose(): AutomationParts {
  dir = mkdtempSync(join(tmpdir(), "tp-compose-automations-"));
  mkdirSync(join(dir, "folder", "automations"), { recursive: true });
  db = Database.openMemory("space");
  const none = () => undefined;
  return composeAutomations({
    requests: { latest: none } as never,
    registry: { implement: none } as never,
    broker: {} as never,
    cluster: { get: none, all: () => [] } as never,
    hub: new Hub(),
    store: { get: () => ({ id: SPACE, archivedAt: null }) } as never,
    layout: { folder: () => join(dir, "folder"), dir: () => dir } as never,
    tokens: {} as never,
    secretKey: () => Buffer.alloc(32, 7),
    nodeId: "node_quay",
    onHost: () => true,
    // Always the database open now: a release closes it and the next open makes another.
    space: () => ({ db, jobs: {} as never }),
    launcher: () => ({}) as never,
    apiUrl: () => "http://127.0.0.1:1",
    notifications: { send: none } as never,
    audit: { record: none },
    log: (line) => logged.push(line),
  });
}

afterEach(async () => {
  await parts?.stop();
  parts = undefined;
  logged.length = 0;
  rmSync(dir, { recursive: true, force: true });
});

describe("a space's automations while its database is closed under them", () => {
  it("ignores file events once the database closed instead of throwing out of the watcher", async () => {
    parts = compose();
    parts.forSpace(SPACE);
    db.close();
    // The restore swapping the folder: new entries under the watched folder.
    mkdirSync(join(dir, "folder", "project"), { recursive: true });
    writeFileSync(join(dir, "folder", "project", "a.txt"), "tide tables\n");
    writeFileSync(join(dir, "folder", "b.txt"), "harbour notes\n");
    // An uncaught exception here fails the run.
    await settle();
  });

  it("starts again on the database open now when the one it had was closed", () => {
    parts = compose();
    const first = parts.forSpace(SPACE);
    db.close();
    db = Database.openMemory("space");
    const again = parts.forSpace(SPACE);
    expect(again).not.toBe(first);
    expect(again.list()).toEqual([]);
  });

  it("stays stopped while held, and starts again after resume", async () => {
    parts = compose();
    const first = parts.forSpace(SPACE);
    await parts.hold(SPACE);
    expect(parts.held(SPACE)).toBe(true);
    expect(() => parts?.forSpace(SPACE)).toThrow(/being restored/);
    db.close();
    writeFileSync(join(dir, "folder", "c.txt"), "while held\n");
    await settle();
    db = Database.openMemory("space");
    parts.resume(SPACE);
    const again = parts.forSpace(SPACE);
    expect(again).not.toBe(first);
    expect(again.list()).toEqual([]);
  });
});
