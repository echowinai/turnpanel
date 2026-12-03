import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiKey, jobToken, session } from "../testing/fakes.js";
import { readOnlyProblem } from "./service.js";
import { type AppsKit, PRIYA, SAM, SPACE, setupApps, VIEWER } from "./test-kit.js";

let kit: AppsKit;
let appId: string;

beforeEach(async () => {
  kit = setupApps();
  appId = (await kit.installed()).appId;
});
afterEach(() => kit.cleanup());

const as = (id: string) => kit.principal(id);
const sql = (text: string, params: unknown[] = []) =>
  kit.apps.bridge.call(as(SAM), kit.open(SAM, appId).token, "db.exec", { sql: text, params });

type Logs = {
  entries: {
    level: string;
    source: string;
    message: string;
    count: number;
    personId: string | null;
    view: string | null;
  }[];
  total: number;
};
const logs = (input: Record<string, unknown> = {}, by = session(SAM)) =>
  kit.call(by, "apps.logs", { appId, ...input }) as Promise<Logs>;

describe("apps.logs", () => {
  it("returns what open copies forwarded, with who met it and where, and nothing else", async () => {
    const open = kit.open(SAM, appId);
    kit.apps.bridge.log(as(SAM), open.token, "main", [
      { level: "warn", source: "console", message: "Shelf is almost full" },
      { level: "error", source: "error", message: "Cannot read the shelf (main.jsx:4)" },
    ]);
    const r = await logs();
    expect(r.total).toBe(2);
    expect(r.entries).toMatchObject([
      {
        level: "warn",
        source: "console",
        message: "Shelf is almost full",
        personId: SAM,
        view: "main",
        count: 1,
      },
      { level: "error", source: "error", message: "Cannot read the shelf (main.jsx:4)", personId: SAM },
    ]);
    expect((await logs({ level: "error" })).entries.map((e) => e.level)).toEqual(["error"]);
  });

  it("records failed calls to the host by tool and reason, never the arguments", async () => {
    const open = kit.open(SAM, appId);
    await expect(
      kit.apps.bridge.call(as(SAM), open.token, "web.fetch", { url: "https://secret.example/?key=hunter2" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      kit.apps.bridge.call(as(SAM), open.token, "db.query", { sql: "select * from missing_table" }),
    ).rejects.toBeTruthy();
    const text = JSON.stringify(await logs());
    expect(text).toMatch(/web\.fetch failed \(forbidden\)/);
    expect(text).toMatch(/db\.query failed/);
    expect(text).not.toContain("hunter2");
  });

  it("folds repeats, keeps only the newest 200 and filters by time", async () => {
    const open = kit.open(SAM, appId);
    for (let i = 0; i < 3; i++)
      kit.apps.bridge.log(as(SAM), open.token, null, [
        { level: "error", source: "console", message: "same" },
      ]);
    expect((await logs()).entries).toMatchObject([{ message: "same", count: 3 }]);
    for (let i = 0; i < 250; i++)
      kit.apps.bridge.log(as(SAM), open.token, null, [
        { level: "warn", source: "console", message: `line ${i}` },
      ]);
    const all = await logs({ limit: 200 });
    expect(all.total).toBe(200);
    expect(all.entries.at(-1)?.message).toBe("line 249");
    expect(all.entries[0]?.message).toBe("line 50");
    expect((await logs({ since: "2999-01-01T00:00:00.000Z" })).entries).toEqual([]);
  });

  it("truncates a long message", async () => {
    kit.apps.bridge.log(as(SAM), kit.open(SAM, appId).token, null, [
      { level: "error", source: "console", message: "x".repeat(5000) },
    ]);
    expect(((await logs()).entries[0]?.message.length ?? 0) <= 503).toBe(true);
  });

  it("takes entries only from the person the session belongs to", async () => {
    const open = kit.open(SAM, appId);
    expect(() =>
      kit.apps.bridge.log(as(PRIYA), open.token, null, [{ level: "error", source: "console", message: "x" }]),
    ).toThrow(/someone else/);
    expect(() =>
      kit.apps.bridge.log(as(SAM), `${open.token.slice(0, -3)}AAA`, null, [
        { level: "error", source: "console", message: "x" },
      ]),
    ).toThrow();
    expect((await logs()).total).toBe(0);
  });

  it("is for people who can manage apps, and works for keys and jobs", async () => {
    await expect(logs({}, session(VIEWER))).rejects.toMatchObject({ code: "forbidden" });
    expect((await logs({}, jobToken(SAM, SPACE))).total).toBe(0);
    expect((await logs({}, apiKey(SAM, "manage", [SPACE]))).total).toBe(0);
    await expect(logs({}, apiKey(SAM, "read", [SPACE]))).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("apps.inspect", () => {
  it("shows the manifest, build, grants, tables with columns and counts, and storage key names only", async () => {
    await sql("insert into items (title) values (?)", ["Buy seed potatoes"]);
    await sql("insert into items (title) values (?)", ["Sow beans"]);
    const open = kit.open(SAM, appId);
    await kit.apps.bridge.call(as(SAM), open.token, "storage.set", {
      scope: "app",
      key: "settings",
      value: { pin: "4321" },
    });
    await kit.apps.bridge.call(as(SAM), open.token, "storage.set", {
      scope: "person",
      key: "draft",
      value: "mine",
    });
    const r = (await kit.call(session(SAM), "apps.inspect", { appId })) as {
      name: string;
      version: string;
      buildId: string;
      capabilities: string[];
      manifest: { id: string };
      database: {
        version: number;
        tables: { name: string; rows: number; columns: { name: string; primaryKey: boolean }[] }[];
      };
      storage: { appKeys: string[] };
    };
    expect(r.manifest.id).toBe(appId);
    expect(r.name).toBe("Reading list");
    expect(r.buildId).toMatch(/^[0-9a-f]{16}$/);
    expect(r.capabilities).toEqual(["storage"]);
    expect(r.database.version).toBeGreaterThan(0);
    const items = r.database.tables.find((t) => t.name === "items");
    expect(items?.rows).toBe(2);
    expect(items?.columns.map((c) => c.name)).toEqual(expect.arrayContaining(["id", "title", "done"]));
    expect(items?.columns.find((c) => c.name === "id")?.primaryKey).toBe(true);
    expect(
      r.database.tables.map((t) => t.name).some((n) => n.startsWith("__tp_") || n.startsWith("sqlite_")),
    ).toBe(false);
    expect(r.storage.appKeys).toEqual(["settings"]);
    const text = JSON.stringify(r);
    expect(text).not.toContain("4321");
    expect(text).not.toContain("draft");
    expect(text).not.toContain("Buy seed potatoes");
  });

  it("refuses an app that isn't installed, and a viewer", async () => {
    await expect(
      kit.call(session(SAM), "apps.inspect", { appId: "app_00000000000000000000000000" }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(kit.call(session(VIEWER), "apps.inspect", { appId })).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});

describe("apps.query", () => {
  const query = (text: string, params: unknown[] = [], by = session(SAM)) =>
    kit.call(by, "apps.query", { appId, sql: text, params }) as Promise<{
      columns: string[];
      rows: Record<string, unknown>[];
      truncated: boolean;
    }>;

  it("reads rows with parameters", async () => {
    await sql("insert into items (title) values (?)", ["Buy seed potatoes"]);
    await sql("insert into items (title) values (?)", ["Sow beans"]);
    const r = await query("select title from items where title like ? order by id", ["Sow%"]);
    expect(r.columns).toEqual(["title"]);
    expect(r.rows).toEqual([{ title: "Sow beans" }]);
    const cte = await query("with t as (select title from items) select count(*) as n from t");
    expect(cte.rows).toEqual([{ n: 2 }]);
  });

  it("returns at most 200 rows and says so", async () => {
    const rows = Array.from({ length: 250 }, (_, i) => ({
      sql: "insert into items (title) values (?)",
      params: [`item ${i}`],
    }));
    const database = kit.apps.appService.appDatabase(SPACE, appId);
    await database.batch(rows);
    const r = await query("select id from items order by id");
    expect(r.rows).toHaveLength(200);
    expect(r.truncated).toBe(true);
  });

  it("refuses anything that is not one read-only statement, and leaves the data alone", async () => {
    await sql("insert into items (title) values (?)", ["Keep me"]);
    for (const bad of [
      "delete from items",
      "insert into items (title) values ('x')",
      "update items set title = 'x'",
      "drop table items",
      "pragma user_version = 9",
      "attach database 'x.db' as other",
      "select 1; delete from items",
      "with gone as (select 1) delete from items",
      "create table t (a)",
    ]) {
      await expect(query(bad), bad).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect((await query("select count(*) as n from items")).rows).toEqual([{ n: 1 }]);
  });

  it("allows words that only appear inside a string or a comment", async () => {
    expect((await query("select 'delete from items' as note -- drop table items")).rows).toEqual([
      { note: "delete from items" },
    ]);
    expect(readOnlyProblem("SELECT replace(title, 'a', 'b') FROM items;")).toBeUndefined();
  });

  it("is for managers only and needs an installed app", async () => {
    await expect(query("select 1", [], session(VIEWER))).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      kit.call(session(SAM), "apps.query", { appId: "app_00000000000000000000000000", sql: "select 1" }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("is audited as a tool call without the SQL", async () => {
    await query("select 'private marker' as v");
    await kit.call(session(SAM), "apps.inspect", { appId });
    await logs();
    const calls = kit.audit.events.filter((r) => r.action === "tool.called");
    const names = calls.map((r) => (r.target as { name?: string } | undefined)?.name);
    expect(names).toEqual(expect.arrayContaining(["apps.query", "apps.inspect", "apps.logs"]));
    expect(JSON.stringify(kit.audit.events)).not.toContain("private marker");
  });
});

describe("apps.test with a renderer", () => {
  it("passes what the renderer found through and fails the test on runtime errors", async () => {
    const seen: {
      appId: string;
      capabilities: string[];
      outDir: string;
      agentDir: string;
      widths: number[];
    }[] = [];
    const k = setupApps({
      renderer: {
        async render(input) {
          seen.push(input);
          return {
            screenshots: [{ theme: "light", width: 390, path: `${input.agentDir}/light-390.png` }],
            console: ["[warn] Shelf is almost full"],
            errors: ["Uncaught: Error: Cannot read the shelf"],
            lint: [],
          };
        },
      },
    });
    try {
      const { appId: id } = await k.installed();
      const r = (await k.call(session(SAM), "apps.test", { appId: id })) as {
        ok: boolean;
        rendered: boolean;
        errors: string[];
        console: string[];
        screenshots: { path: string }[];
      };
      expect(r.rendered).toBe(true);
      expect(r.ok).toBe(false);
      expect(r.errors).toEqual(["Uncaught: Error: Cannot read the shelf"]);
      expect(r.console).toEqual(["[warn] Shelf is almost full"]);
      expect(r.screenshots[0]?.path).toBe(`/space/apps/${id}/.test/light-390.png`);
      expect(seen[0]).toMatchObject({ appId: id, capabilities: ["storage"], widths: [390, 1280] });
      expect(seen[0]?.outDir.endsWith(join("apps", id, ".test"))).toBe(true);
    } finally {
      await k.cleanup();
    }
  });

  it("keeps the build results and says why when the browser fails", async () => {
    const k = setupApps({
      renderer: {
        async render() {
          throw new Error("Chromium was not found.");
        },
      },
    });
    try {
      const { appId: id } = await k.installed();
      const r = (await k.call(session(SAM), "apps.test", { appId: id })) as {
        ok: boolean;
        rendered: boolean;
        renderNote: string;
      };
      expect(r.ok).toBe(true);
      expect(r.rendered).toBe(false);
      expect(r.renderNote).toMatch(/could not be rendered: Chromium was not found/);
    } finally {
      await k.cleanup();
    }
  });
});
