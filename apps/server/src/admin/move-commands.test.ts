import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Harness, SAM } from "../identity/harness.js";
import { createOwner } from "../identity/people.js";
import type { MoveSource } from "../move/source.js";
import type { MoveTarget } from "../move/target.js";
import { buildHostCommands, type HostCommandDeps } from "./commands.js";

// `turnpanel move ...` over the admin socket (migration.md section 10): the shell acts for the owner.

const MOVE = { id: "mov_1", state: "seeding", target: null, snapshots: [], error: null };

let h: Harness;
let owner: string;
let calls: unknown[][];
let commands: ReturnType<typeof buildHostCommands>;
beforeEach(async () => {
  h = new Harness();
  owner = (await createOwner(h.ctx, SAM)).personId;
  calls = [];
  const record =
    <T>(name: string, answer: T) =>
    (...a: unknown[]) => {
      calls.push([name, ...a]);
      return answer;
    };
  const source = {
    start: record("start", Promise.resolve({ move: MOVE, code: "tpmove1.x.y" })),
    confirm: record("confirm", MOVE),
    switch: record("switch", MOVE),
    cancel: record("cancel", Promise.resolve({ ...MOVE, state: "cancelled" })),
    get: () => MOVE,
    list: () => [MOVE],
    plan: record("plan", { sizeBytes: 1234, blockers: [] }),
  } as unknown as MoveSource;
  const target = {
    open: record(
      "open",
      Promise.resolve({
        moveId: "mov_1",
        organization: { id: "wsp_1", name: "Ada" },
        source: "https://ada.example.org",
        checkPhrase: "abandon ability able about above absent",
        spaces: [],
      }),
    ),
    openFile: record(
      "openFile",
      Promise.resolve({ organization: { id: "wsp_1", name: "Ada" }, source: "https://ada.example.org" }),
    ),
    importFile: record("importFile", undefined),
    status: () => ({
      state: "seeding",
      moveId: "mov_1",
      bytesDone: 10,
      bytesTotal: 20,
      snapshotsRestored: 1,
      error: null,
    }),
  } as unknown as MoveTarget;
  commands = buildHostCommands({
    db: h.db,
    move: () => ({ source, target }),
    publicUrl: () => "https://studio.example.net",
    signinLink: (personId: string) => `link-for-${personId}`,
  } as unknown as HostCommandDeps);
});
afterEach(() => h.close());

async function run(name: string, args: string[]) {
  const out: string[] = [];
  const handler = commands.get(name);
  if (!handler) throw new Error(`no ${name}`);
  const code = await handler(args, {
    out: (t) => out.push(t),
    err: (t) => out.push(t),
    signal: new AbortController().signal,
  });
  return { code, out: out.join("") };
}

describe("turnpanel move", () => {
  it("starts a move as the owner and prints the code", async () => {
    const r = await run("move start", ["--transport", "direct", "--undo-hours", "48"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("turnpanel move receive --code tpmove1.x.y");
    expect(calls[0]).toEqual(["start", { transport: "direct", undoHours: 48 }, owner]);
  });

  it("checks and activates a file requested explicitly from the shell", async () => {
    const result = await run("move receive", ["--code", "tpmove1.x.y", "--file", "/tmp/fictional.tpmove"]);
    expect(result.code).toBe(0);
    expect(calls).toEqual([["openFile", "tpmove1.x.y", "/tmp/fictional.tpmove"], ["importFile"]]);
    expect(result.out).toContain("Importing Ada from https://ada.example.org");
  });

  it("confirm and cancel print the move as JSON with --json, for programs like the fleet agent", async () => {
    const c = await run("move confirm", [
      "mov_1",
      "abandon",
      "ability",
      "able",
      "about",
      "above",
      "absent",
      "--json",
    ]);
    expect(JSON.parse(c.out)).toMatchObject({ id: "mov_1", state: "seeding" });
    expect(calls.at(-1)).toEqual(["confirm", "mov_1", "abandon ability able about above absent", owner]);
    const x = await run("move cancel", ["mov_1", "--json"]);
    expect(JSON.parse(x.out)).toMatchObject({ id: "mov_1" });
  });

  it("gives the moved organization's owner a one-time sign-in link (move owner-link)", async () => {
    const r = await run("move owner-link", ["--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({
      email: SAM.email,
      url: `https://studio.example.net/sign-in-link?token=link-for-${owner}`,
    });
    const plain = await run("move owner-link", []);
    expect(plain.out).toContain("connect your TurnPanel account in Settings, or set a password");
  });

  it("confirms with the six words, joined", async () => {
    await run("move confirm", ["mov_1", "abandon", "ability", "able", "about", "above", "absent"]);
    expect(calls[0]).toEqual(["confirm", "mov_1", "abandon ability able about above absent", owner]);
  });

  it("switches at a time and shows the state", async () => {
    const r = await run("move switch", ["mov_1", "--at", "now"]);
    expect(calls[0]).toEqual(["switch", "mov_1", "now", owner]);
    expect(r.out).toContain("Move mov_1: seeding");
  });

  it("receives with --json, for programs: the move and its check phrase", async () => {
    const r = await run("move receive", ["--code", "tpmove1.x.y", "--json"]);
    expect(calls[0]).toEqual(["open", "tpmove1.x.y"]);
    expect(JSON.parse(r.out)).toMatchObject({
      moveId: "mov_1",
      checkPhrase: "abandon ability able about above absent",
    });
  });

  it("plans and reports the target's status as JSON", async () => {
    expect(JSON.parse((await run("move plan", ["--json"])).out)).toEqual({ sizeBytes: 1234, blockers: [] });
    expect(JSON.parse((await run("move target-status", ["--json"])).out)).toMatchObject({
      state: "seeding",
      moveId: "mov_1",
    });
  });

  it("lists moves as JSON", async () => {
    const r = await run("move status", ["--json"]);
    expect(JSON.parse(r.out)).toEqual([MOVE]);
  });
});
