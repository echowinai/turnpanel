import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { topicsFor } from "./bridge.js";
import { type AppsKit, ELSEWHERE, PRIYA, SAM, SAM_PHOTO, SPACE, setupApps, VIEWER } from "./test-kit.js";

let kit: AppsKit;
let appId: string;

beforeEach(async () => {
  kit = setupApps({ withMemoryTool: true });
  const r = await kit.installed([], { capabilities: ["storage", "tools:memory.search"] });
  // The first install of an app that asks for more than storage waits for the person.
  expect(r.result.status).toBe("needs_approval");
  appId = r.appId;
  const approved = await kit.call(kit.principal(SAM), "apps.install", {
    appId,
    approvedHash: r.result.manifestHash,
  });
  expect((approved as { status: string }).status).toBe("installed");
});
afterEach(() => kit.cleanup());

const call = (token: string, as: string, tool: string, args: unknown) =>
  kit.apps.bridge.call(kit.principal(as), token, tool, args);

describe("app sessions", () => {
  it("open for a signed-in member and carry the person and the page", () => {
    const open = kit.open(SAM, appId);
    expect(open.token.startsWith("tp_app_")).toBe(true);
    expect(open.context.person.displayName).toBe("Sam Rivera");
    expect(open.contentUrl).toMatch(new RegExp(`^/app-content/${SPACE}/${appId}/[0-9a-f]{16}$`));
    expect(open.capabilities).toEqual(["storage", "tools:memory.search"]);
    expect(open.topics).toEqual(expect.arrayContaining(["db.changed", "storage.changed", "memory.changed"]));
  });

  it("don't open for a person outside the space, or for an API key", () => {
    expect(() => kit.apps.bridge.open(kit.principal("usr_stranger"), SPACE, appId)).toThrow();
    expect(() =>
      kit.apps.bridge.open(
        { caller: "key", personId: SAM, scope: "manage", spaces: "all", origin: "outside" },
        SPACE,
        appId,
      ),
    ).toThrow(/signed-in person/);
  });

  it("are bound to the person who opened them", async () => {
    const sams = kit.open(SAM, appId);
    await expect(call(sams.token, PRIYA, "storage.get", { key: "a" })).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(await call(sams.token, SAM, "storage.get", { key: "a" })).toMatchObject({ found: false });
  });

  it("end when the app is closed, and can't be forged", async () => {
    const open = kit.open(SAM, appId);
    kit.apps.bridge.close(open.token);
    await expect(call(open.token, SAM, "storage.get", { key: "a" })).rejects.toMatchObject({
      code: "unauthenticated",
    });
    const another = kit.open(SAM, appId);
    const forged = `${another.token.slice(0, -3)}AAA`;
    await expect(call(forged, SAM, "storage.get", { key: "a" })).rejects.toMatchObject({
      code: "unauthenticated",
    });
  });

  it("need the person's own session to be presented", async () => {
    const open = kit.open(SAM, appId);
    await expect(kit.apps.bridge.call(null, open.token, "storage.get", { key: "a" })).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});

describe("what an app may call", () => {
  it("refuses a tool its manifest didn't declare, and records the refusal", async () => {
    const { token } = kit.open(SAM, appId);
    await expect(call(token, SAM, "web.fetch", { url: "https://example.org/" })).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "not_declared" },
    });
    await expect(call(token, SAM, "memory.save", { name: "x", body: "y" })).rejects.toThrow(
      /didn't declare tools:memory.save/,
    );
    const denied = kit.audit.events.filter((e) => e.action === "access.denied");
    expect(denied).toHaveLength(2);
    expect(denied[0]).toMatchObject({
      actor: { type: "app", id: appId, person: SAM },
      reason: "not_declared",
    });
  });

  it("allows a declared tool and runs it as an app principal", async () => {
    const { token } = kit.open(SAM, appId);
    expect(await call(token, SAM, "memory.search", { query: "tea" })).toEqual({ items: [] });
    const entry = kit.audit.events.find(
      (e) => e.action === "tool.called" && e.target?.name === "memory.search",
    );
    expect(entry?.actor).toMatchObject({ type: "app", id: appId, person: SAM, via: "app" });
  });

  it("gives the viewer their own name and photo without a capability, and null for no photo", async () => {
    const sam = kit.open(SAM, appId);
    expect(await call(sam.token, SAM, "people.myProfile", {})).toEqual({
      id: SAM,
      name: "Sam Rivera",
      image: SAM_PHOTO,
    });
    // The person comes from the session, never from the arguments.
    const vic = kit.open(VIEWER, appId);
    expect(await call(vic.token, VIEWER, "people.myProfile", { personId: SAM })).toEqual({
      id: VIEWER,
      name: "Vic Viewer",
      image: null,
    });
    expect(kit.audit.events.filter((e) => e.action === "access.denied")).toHaveLength(0);
  });

  it("lists the space's people only when the manifest declares tools:people.inSpace", async () => {
    const { token } = kit.open(SAM, appId);
    await expect(call(token, SAM, "people.inSpace", {})).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "not_declared" },
    });
  });

  it("gives every person in the app's space, for any viewer, and no one from elsewhere", async () => {
    const r = await kit.installed([], { capabilities: ["storage", "tools:people.inSpace"] });
    await kit.call(kit.principal(SAM), "apps.install", {
      appId: r.appId,
      approvedHash: r.result.manifestHash,
    });
    const everyone = [
      { id: SAM, name: "Sam Rivera", image: SAM_PHOTO },
      { id: PRIYA, name: "Priya Shah", image: null },
      { id: VIEWER, name: "Vic Viewer", image: null },
    ];
    for (const who of [SAM, VIEWER]) {
      const { token } = kit.open(who, r.appId);
      const { items } = (await call(token, who, "people.inSpace", {})) as { items: { id: string }[] };
      expect(items).toEqual(everyone);
      expect(items.map((p) => p.id)).not.toContain(ELSEWHERE);
    }
  });

  it("refuses a tool apps can't call at all, even if the manifest names it", async () => {
    const { token } = kit.open(SAM, appId);
    await expect(call(token, SAM, "spaces.create", { name: "x" })).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("keeps the person's rights: a viewer can read the database but not write it", async () => {
    const sam = kit.open(SAM, appId);
    await call(sam.token, SAM, "db.exec", { sql: "insert into items (title) values (?)", params: ["Tea"] });
    const vic = kit.open(VIEWER, appId);
    const read = (await call(vic.token, VIEWER, "db.query", { sql: "select title from items" })) as {
      rows: unknown[];
    };
    expect(read.rows).toEqual([{ title: "Tea" }]);
    await expect(
      call(vic.token, VIEWER, "db.exec", { sql: "insert into items (title) values (?)", params: ["Nope"] }),
    ).rejects.toMatchObject({ code: "forbidden" });
    // Their own private settings are still theirs to save.
    await expect(
      call(vic.token, VIEWER, "storage.set", { scope: "person", key: "theme", value: "dark" }),
    ).resolves.toBeDefined();
    await expect(
      call(vic.token, VIEWER, "storage.set", { scope: "app", key: "theme", value: "dark" }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("needs files:, net: and shared: capabilities for their tools and scopes", async () => {
    const { token } = kit.open(SAM, appId);
    await expect(call(token, SAM, "files.read", { path: "/space/notes.md" })).rejects.toThrow(
      /didn't declare access to \/space\/notes.md/,
    );
    await expect(call(token, SAM, "storage.get", { scope: "shared:reading", key: "a" })).rejects.toThrow(
      /didn't declare shared:reading/,
    );
  });

  it("limits how fast an app may call", async () => {
    const kit2 = setupApps();
    try {
      const { appId: id } = await kit2.installed();
      const bridge = kit2.apps.bridge as unknown as { deps: { rate?: unknown } };
      bridge.deps.rate = { calls: 3, windowMs: 60_000 };
      const { token } = kit2.open(SAM, id);
      for (let i = 0; i < 3; i++)
        await kit2.apps.bridge.call(kit2.principal(SAM), token, "storage.get", { key: "a" });
      await expect(
        kit2.apps.bridge.call(kit2.principal(SAM), token, "storage.get", { key: "a" }),
      ).rejects.toMatchObject({
        code: "rate_limited",
      });
    } finally {
      await kit2.cleanup();
    }
  });
});

describe("person scope", () => {
  it("can't read another person's keys", async () => {
    const sam = kit.open(SAM, appId);
    const priya = kit.open(PRIYA, appId);
    await call(sam.token, SAM, "storage.set", { scope: "person", key: "draft", value: "Sam's note" });
    await call(priya.token, PRIYA, "storage.set", { scope: "person", key: "draft", value: "Priya's note" });
    expect(await call(sam.token, SAM, "storage.get", { scope: "person", key: "draft" })).toMatchObject({
      found: true,
      value: "Sam's note",
    });
    expect(await call(priya.token, PRIYA, "storage.get", { scope: "person", key: "draft" })).toMatchObject({
      found: true,
      value: "Priya's note",
    });
    await call(sam.token, SAM, "storage.set", { scope: "person", key: "only-sam", value: 1 });
    expect(await call(priya.token, PRIYA, "storage.get", { scope: "person", key: "only-sam" })).toMatchObject(
      { found: false },
    );
    expect(await call(priya.token, PRIYA, "storage.list", { scope: "person" })).toEqual({ keys: ["draft"] });
    expect(await call(sam.token, SAM, "storage.list", { scope: "person" })).toEqual({
      keys: ["draft", "only-sam"],
    });
  });

  it("takes the person from the credential, never from anything the app sends", async () => {
    const priya = kit.open(PRIYA, appId);
    await call(priya.token, PRIYA, "storage.set", { scope: "person", key: "k", value: "p" });
    // Extra fields in the input, such as a user id, are not part of the tool and are ignored.
    const r = await call(kit.open(SAM, appId).token, SAM, "storage.get", {
      scope: "person",
      key: "k",
      userId: PRIYA,
    });
    expect(r).toMatchObject({ found: false });
  });

  it("versions each write and is shared with no one else's app", async () => {
    const { token } = kit.open(SAM, appId);
    expect(await call(token, SAM, "storage.set", { scope: "person", key: "v", value: 1 })).toEqual({
      version: 1,
    });
    expect(await call(token, SAM, "storage.set", { scope: "person", key: "v", value: 2 })).toEqual({
      version: 2,
    });
  });
});

describe("the app's own scope and live data", () => {
  it("shares app-scope values and announces changes on the space's apps topic", async () => {
    const sam = kit.open(SAM, appId);
    const priya = kit.open(PRIYA, appId);
    await call(sam.token, SAM, "storage.set", { key: "title", value: "Shared" });
    expect(await call(priya.token, PRIYA, "storage.get", { key: "title" })).toMatchObject({
      found: true,
      value: "Shared",
    });
    await call(sam.token, SAM, "db.exec", { sql: "insert into items (title) values ('x')" });
    const events = kit.published
      .filter((p) => p.topic === `space:${SPACE}:apps`)
      .map((p) => p.event as { topic: string; data: unknown });
    expect(events.map((e) => e.topic)).toEqual(expect.arrayContaining(["storage.changed", "db.changed"]));
    expect(events.find((e) => e.topic === "db.changed")?.data).toEqual({ tables: ["items"] });
  });

  it("refuses SQL that reaches outside the app's own file", async () => {
    const { token } = kit.open(SAM, appId);
    await expect(
      call(token, SAM, "db.exec", { sql: "attach database '/tmp/x.db' as x" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(call(token, SAM, "db.query", { sql: "select load_extension('x')" })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(call(token, SAM, "db.exec", { sql: "pragma journal_mode = off" })).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});

describe("links to the jobs an app started", () => {
  /** An app holding tools:jobs.start, approved by Sam. */
  async function jobsApp() {
    const r = await kit.installed([], { capabilities: ["storage", "tools:jobs.start"] });
    await kit.call(kit.principal(SAM), "apps.install", {
      appId: r.appId,
      approvedHash: r.result.manifestHash,
    });
    return r.appId;
  }
  const job = (
    id: string,
    origin: { kind: "app"; appId: string } | undefined,
    archivedAt: string | null = null,
  ) => kit.jobs.set(id, { id, title: "Summary: Dune", status: "idle", origin, archivedAt });

  it("answers for a job the app started, archived or not", async () => {
    const id = await jobsApp();
    job("job_mine", { kind: "app", appId: id });
    job("job_old", { kind: "app", appId: id }, "2026-10-30T10:00:00.000Z");
    const { token } = kit.open(SAM, id);
    expect(kit.apps.bridge.jobLink(kit.principal(SAM), token, "job_mine")).toEqual({
      jobId: "job_mine",
      state: "available",
      title: "Summary: Dune",
      status: "idle",
    });
    expect(kit.apps.bridge.jobLink(kit.principal(SAM), token, "job_old")).toMatchObject({
      state: "archived",
    });
  });

  it("says a deleted job is missing instead of failing", async () => {
    const id = await jobsApp();
    const { token } = kit.open(SAM, id);
    expect(kit.apps.bridge.jobLink(kit.principal(SAM), token, "job_gone")).toEqual({
      jobId: "job_gone",
      state: "missing",
    });
  });

  it("refuses a job someone else or another app started, and logs it", async () => {
    const id = await jobsApp();
    job("job_person", undefined);
    job("job_other", { kind: "app", appId: "app_01jotheraaaaaaaaaaaaaaaaaa" });
    const { token } = kit.open(SAM, id);
    for (const jobId of ["job_person", "job_other"]) {
      expect(() => kit.apps.bridge.jobLink(kit.principal(SAM), token, jobId)).toThrow(
        /only the jobs it started/,
      );
    }
    expect(
      kit.apps.appService.logs.list(SPACE, id, { level: "error", limit: 50 }).entries.map((e) => e.message),
    ).toEqual(expect.arrayContaining([expect.stringMatching(/^job\.open failed \(forbidden\)/)]));
  });

  it("checks a job to embed by the same rule, and logs a refusal as job.embed", async () => {
    const id = await jobsApp();
    job("job_mine", { kind: "app", appId: id });
    job("job_person", undefined);
    const { token } = kit.open(SAM, id);
    expect(kit.apps.bridge.jobLink(kit.principal(SAM), token, "job_mine", "embed")).toMatchObject({
      state: "available",
    });
    expect(kit.apps.bridge.jobLink(kit.principal(SAM), token, "job_gone", "embed")).toEqual({
      jobId: "job_gone",
      state: "missing",
    });
    expect(() => kit.apps.bridge.jobLink(kit.principal(SAM), token, "job_person", "embed")).toThrow(
      /only the jobs it started/,
    );
    expect(
      kit.apps.appService.logs.list(SPACE, id, { level: "error", limit: 50 }).entries.map((e) => e.message),
    ).toEqual(expect.arrayContaining([expect.stringMatching(/^job\.embed failed \(forbidden\)/)]));
  });

  it("needs the tools:jobs.start grant and the person's own session", async () => {
    job("job_mine", { kind: "app", appId });
    const { token } = kit.open(SAM, appId);
    expect(() => kit.apps.bridge.jobLink(kit.principal(SAM), token, "job_mine")).toThrow(
      /didn't declare tools:jobs.start/,
    );
    const id = await jobsApp();
    job("job_theirs", { kind: "app", appId: id });
    const sams = kit.open(SAM, id);
    expect(() => kit.apps.bridge.jobLink(kit.principal(PRIYA), sams.token, "job_theirs")).toThrow(
      /belongs to someone else/,
    );
    expect(() => kit.apps.bridge.jobLink(null, sams.token, "job_theirs")).toThrow(/belongs to someone else/);
  });
});

it("grants usage invalidation topics only to apps permitted to read usage", () => {
  expect(topicsFor(["storage"])).not.toContain("usage.changed");
  expect(topicsFor(["tools:harnesses.usage"])).toEqual(
    expect.arrayContaining(["usage.changed", "account.changed"]),
  );
});
