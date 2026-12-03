import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Principal } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiKey, session } from "../testing/fakes.js";
import { type AppsKit, OTHER, PRIYA, SAM, SPACE, setupApps, VIEWER } from "./test-kit.js";
import { freeName } from "./transfer.js";

let kit: AppsKit;
beforeEach(() => {
  kit = setupApps({ secretNames: (id) => (id === OTHER ? ["SHEET_KEY"] : []) });
});
afterEach(() => kit.cleanup());

const TOOL = {
  name: "add_book",
  description: "Add a book to the reading list.",
  input: { type: "object", properties: { title: { type: "string" } } },
  program: "add-book",
};

type Transfer = { status: string; appId: string | null; name: string; notes: string[]; manifestHash: string };
type Plan = {
  name: string;
  nameTaken: boolean;
  problem: string | null;
  manifestHash: string;
  needsApproval: boolean;
  includes: string[];
  data: { bytes: number; rows: number; personValues: number; fileBytes: number };
  secrets: { name: string; presentThere: boolean }[];
  notes: string[];
};

const folderOf = (space: string, appId: string) => join(kit.dir, "spaces", space, "folder", "apps", appId);
const dbFileOf = (space: string, appId: string) => join(kit.dir, "spaces", space, "apps", `${appId}.sqlite`);
const appsIn = async (space: string) =>
  (
    (await kit.call(session(SAM), "apps.list", {}, space)) as {
      items: { id: string; name: string; status: string; enabled: boolean }[];
    }
  ).items;
const titles = async (space: string, appId: string) =>
  (await kit.apps.appService.appDatabase(space, appId).query("select title from items order by id")).rows.map(
    (r) => r.title,
  );

/** A reading list with two books, an app setting and Sam's and Priya's own saved values. */
async function withData(patch: Record<string, unknown> = {}) {
  const { appId, result } = await kit.installed([], patch);
  if (result.status === "needs_approval")
    await kit.call(session(SAM), "apps.install", { appId, approvedHash: result.manifestHash });
  const db = kit.apps.appService.appDatabase(SPACE, appId);
  await db.exec("insert into items (title) values (?)", ["Middlemarch"]);
  await db.exec("insert into items (title) values (?)", ["Piranesi"]);
  await db.kvSet("sort", "title");
  const asApp = (personId: string): Principal => ({ ...session(personId), caller: "app", appId });
  await kit.apps.storage.set(SPACE, asApp(SAM), "person", "draft", "Sam's note");
  await kit.apps.storage.set(SPACE, asApp(PRIYA), "person", "draft", "Priya's note");
  return appId;
}

const personValues = (space: string, appId: string) =>
  kit
    .dbOf(space)
    .all<{ user_id: string; value: string }>(
      "select user_id, value from app_person_storage where app_id = ? order by user_id",
      [appId],
    );

describe("copying an app to another space", () => {
  it("with its data: a new, working app with the same rows and settings, and only your own saved values", async () => {
    const appId = await withData();
    const plan = (await kit.call(session(SAM), "apps.transferPlan", {
      appId,
      toSpace: OTHER,
      mode: "copy",
      withData: true,
    })) as Plan;
    expect(plan.problem).toBeNull();
    expect(plan.data.rows).toBe(3);
    expect(plan.data.personValues).toBe(1);
    expect(plan.data.bytes).toBeGreaterThan(0);

    const r = (await kit.call(session(SAM), "apps.copy", {
      appId,
      toSpace: OTHER,
      withData: true,
    })) as Transfer;
    expect(r.status).toBe("copied");
    expect(r.appId).not.toBe(appId);
    const copy = r.appId as string;
    expect(await appsIn(OTHER)).toMatchObject([
      { id: copy, name: "Reading list", status: "installed", enabled: true },
    ]);
    expect(await titles(OTHER, copy)).toEqual(["Middlemarch", "Piranesi"]);
    expect((await kit.apps.appService.appDatabase(OTHER, copy).kvGet("sort")).value).toBe("title");
    expect(personValues(OTHER, copy)).toEqual([{ user_id: SAM, value: JSON.stringify("Sam's note") }]);
    // The manifest names the new id, so the folder is a project of its own.
    const read = kit.apps.appService.projects.readManifest(OTHER, copy);
    expect(read.ok && read.manifest.id).toBe(copy);

    // The original is untouched and independent.
    expect(await appsIn(SPACE)).toMatchObject([{ id: appId, status: "installed", enabled: true }]);
    await kit.apps.appService.appDatabase(OTHER, copy).exec("delete from items");
    expect(await titles(SPACE, appId)).toEqual(["Middlemarch", "Piranesi"]);
    expect(personValues(SPACE, appId)).toHaveLength(2);
    expect(kit.audit.actions()).toContain("app.copied");
  });

  it("without data: a working app with an empty, migrated database", async () => {
    const appId = await withData();
    const r = (await kit.call(session(SAM), "apps.copy", {
      appId,
      toSpace: OTHER,
      withData: false,
    })) as Transfer;
    expect(r.status).toBe("copied");
    const copy = r.appId as string;
    expect(await titles(OTHER, copy)).toEqual([]);
    expect((await kit.apps.appService.appDatabase(OTHER, copy).kvGet("sort")).found).toBe(false);
    expect((await kit.apps.appService.appDatabase(OTHER, copy).info()).version).toBe(1);
    expect(personValues(OTHER, copy)).toEqual([]);
    await kit.apps.appService.appDatabase(OTHER, copy).exec("insert into items (title) values ('Ok')");
  });

  it("names a clashing copy '(copy)', then '(copy 2)'", async () => {
    const appId = await withData();
    const first = (await kit.call(session(SAM), "apps.copy", {
      appId,
      toSpace: OTHER,
      withData: false,
    })) as Transfer;
    expect(first.name).toBe("Reading list");
    const plan = (await kit.call(session(SAM), "apps.transferPlan", {
      appId,
      toSpace: OTHER,
      mode: "copy",
      withData: false,
    })) as Plan;
    expect(plan).toMatchObject({ nameTaken: true, name: "Reading list (copy)" });
    const second = (await kit.call(session(SAM), "apps.copy", {
      appId,
      toSpace: OTHER,
      withData: false,
    })) as Transfer;
    const third = (await kit.call(session(SAM), "apps.copy", {
      appId,
      toSpace: OTHER,
      withData: false,
    })) as Transfer;
    expect([second.name, third.name]).toEqual(["Reading list (copy)", "Reading list (copy 2)"]);
    expect((await appsIn(OTHER)).map((a) => a.name).sort()).toEqual([
      "Reading list",
      "Reading list (copy 2)",
      "Reading list (copy)",
    ]);
    expect(freeName("Leads tracker", new Set(["leads tracker (copy)"]))).toBe("Leads tracker (copy 2)");
  });

  it("copies a draft as a draft, files only", async () => {
    const { appId } = (await kit.call(session(SAM), "apps.create", { name: "Sketch" })) as { appId: string };
    const r = (await kit.call(session(SAM), "apps.copy", {
      appId,
      toSpace: OTHER,
      withData: true,
    })) as Transfer;
    expect(r.status).toBe("copied");
    expect(await appsIn(OTHER)).toMatchObject([{ id: r.appId, status: "draft" }]);
  });

  it("asks a person to approve what the app may do, and never lets a key approve", async () => {
    const appId = await withData({ capabilities: ["tools:jobs.start"] });
    const plan = (await kit.call(session(SAM), "apps.transferPlan", {
      appId,
      toSpace: OTHER,
      mode: "copy",
      withData: false,
    })) as Plan;
    expect(plan.needsApproval).toBe(true);
    const asked = (await kit.call(session(SAM), "apps.copy", {
      appId,
      toSpace: OTHER,
      withData: false,
    })) as Transfer;
    expect(asked.status).toBe("needs_approval");
    expect(await appsIn(OTHER)).toEqual([]);
    const byKey = (await kit.call(apiKey(SAM, "manage", [SPACE, OTHER]), "apps.copy", {
      appId,
      toSpace: OTHER,
      withData: false,
      approvedHash: plan.manifestHash,
    })) as Transfer;
    expect(byKey.status).toBe("needs_approval");
    const done = (await kit.call(session(SAM), "apps.copy", {
      appId,
      toSpace: OTHER,
      withData: false,
      approvedHash: plan.manifestHash,
    })) as Transfer;
    expect(done.status).toBe("copied");
  });

  it("needs rights to install apps in the other space", async () => {
    const appId = await withData();
    // Priya only views the other space.
    const plan = (await kit.call(session(PRIYA), "apps.transferPlan", {
      appId,
      toSpace: OTHER,
      mode: "copy",
      withData: true,
    })) as Plan;
    expect(plan.problem).toBeTruthy();
    await expect(
      kit.call(session(PRIYA), "apps.copy", { appId, toSpace: OTHER, withData: true }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      kit.call(session(SAM), "apps.copy", { appId, toSpace: SPACE, withData: true }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      kit.call(session(SAM), "apps.copy", { appId, toSpace: "spc_nowhere", withData: true }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await appsIn(OTHER)).toEqual([]);
  });

  it("lists the secrets the app names and whether the other space has them, never their values", async () => {
    const appId = await withData({
      secrets: [
        { name: "SHEET_KEY", reason: "Reads the sheet" },
        { name: "MAIL_TOKEN", reason: "Sends the digest" },
      ],
    });
    const plan = (await kit.call(session(SAM), "apps.transferPlan", {
      appId,
      toSpace: OTHER,
      mode: "copy",
      withData: false,
    })) as Plan;
    expect(plan.secrets).toEqual([
      { name: "SHEET_KEY", reason: "Reads the sheet", presentThere: true },
      { name: "MAIL_TOKEN", reason: "Sends the digest", presentThere: false },
    ]);
    const r = (await kit.call(session(SAM), "apps.copy", {
      appId,
      toSpace: OTHER,
      withData: false,
    })) as Transfer;
    expect(r.notes.join(" ")).toMatch(/Set MAIL_TOKEN up in Gamma: secret values are never copied/);
    expect(r.notes.join(" ")).not.toMatch(/SHEET_KEY/);
  });
});

describe("moving an app to another space", () => {
  it("keeps its id and data, moves the Home app choices and tools, and removes it here", async () => {
    const appId = await withData({ tools: [TOOL] });
    await kit.call(session(SAM), "apps.setHome", { appId });
    await kit.call(session(PRIYA), "apps.setHome", { appId });
    expect(kit.apps.ownTools.list(session(SAM), SPACE).map((t) => t.name)).toEqual([
      `apps.${appId}.add_book`,
    ]);

    const plan = (await kit.call(session(SAM), "apps.transferPlan", {
      appId,
      toSpace: OTHER,
      mode: "move",
      withData: true,
    })) as Plan;
    expect(plan.notes.join(" ")).toMatch(/removed from this space/);
    expect(plan.notes.join(" ")).toMatch(/Home app/);

    const r = (await kit.call(session(SAM), "apps.move", {
      appId,
      toSpace: OTHER,
      withData: true,
    })) as Transfer;
    expect(r).toMatchObject({ status: "moved", appId });

    expect(await appsIn(SPACE)).toEqual([]);
    expect(existsSync(folderOf(SPACE, appId))).toBe(false);
    expect(existsSync(dbFileOf(SPACE, appId))).toBe(false);
    expect(personValues(SPACE, appId)).toEqual([]);
    expect(await kit.call(session(SAM), "apps.home", {})).toEqual({ appId: null });

    expect(await appsIn(OTHER)).toMatchObject([{ id: appId, status: "installed", enabled: true }]);
    expect(await titles(OTHER, appId)).toEqual(["Middlemarch", "Piranesi"]);
    expect(personValues(OTHER, appId)).toHaveLength(2);
    expect(await kit.call(session(SAM), "apps.home", {}, OTHER)).toEqual({ appId });

    // Its tools are registered there and nowhere here.
    expect(kit.apps.ownTools.list(session(SAM), SPACE)).toEqual([]);
    expect(kit.apps.ownTools.list(session(SAM), OTHER).map((t) => t.name)).toEqual([
      `apps.${appId}.add_book`,
    ]);
    expect(kit.audit.actions()).toContain("app.moved");
  });

  it("without data starts empty there", async () => {
    const appId = await withData();
    const r = (await kit.call(session(SAM), "apps.move", {
      appId,
      toSpace: OTHER,
      withData: false,
    })) as Transfer;
    expect(r.status).toBe("moved");
    expect(await titles(OTHER, appId)).toEqual([]);
    expect(await appsIn(SPACE)).toEqual([]);
  });

  it("never replaces a Home app someone already chose in the other space", async () => {
    const appId = await withData();
    const theirs = (await kit.call(session(SAM), "apps.create", { name: "Theirs" }, OTHER)) as {
      appId: string;
    };
    await kit.call(session(SAM), "apps.install", { appId: theirs.appId }, OTHER);
    await kit.call(session(SAM), "apps.setHome", { appId: theirs.appId }, OTHER);
    await kit.call(session(SAM), "apps.setHome", { appId });
    await kit.call(session(SAM), "apps.move", { appId, toSpace: OTHER, withData: true });
    expect(await kit.call(session(SAM), "apps.home", {}, OTHER)).toEqual({ appId: theirs.appId });
  });

  it("needs rights to remove it here", async () => {
    const appId = await withData();
    await expect(
      kit.call(session(VIEWER), "apps.move", { appId, toSpace: OTHER, withData: true }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await appsIn(SPACE)).toHaveLength(1);
  });

  it("leaves the app here as it was when the copy fails partway", async () => {
    const appId = await withData();
    // An edit that doesn't build: the copy gets as far as installing there, then fails.
    writeFileSync(
      join(folderOf(SPACE, appId), "main.jsx"),
      "export default function App() { return <div>; }",
    );
    await expect(
      kit.call(session(SAM), "apps.move", { appId, toSpace: OTHER, withData: true }),
    ).rejects.toThrow(/doesn't build/);

    expect(await appsIn(SPACE)).toMatchObject([{ id: appId, status: "installed", enabled: true }]);
    expect(await titles(SPACE, appId)).toEqual(["Middlemarch", "Piranesi"]);
    expect(personValues(SPACE, appId)).toHaveLength(2);
    // Nothing is left behind in the other space.
    expect(await appsIn(OTHER)).toEqual([]);
    expect(existsSync(dbFileOf(OTHER, appId))).toBe(false);
    const root = join(kit.dir, "spaces", OTHER, "folder", "apps");
    expect(existsSync(root) ? readdirSync(root) : []).toEqual([]);
  });

  it("can be cancelled while it copies, leaving both spaces as they were", async () => {
    const appId = await withData();
    kit.hub.tap((_topic, event) => {
      const e = event as { topic?: string; data?: { transferId?: string } };
      if (e.topic === "app.transfer" && e.data?.transferId === "t1")
        kit.apps.transfers.cancel("t1", session(SAM));
    });
    const r = (await kit.call(session(SAM), "apps.move", {
      appId,
      toSpace: OTHER,
      withData: true,
      transferId: "t1",
    })) as Transfer;
    expect(r.status).toBe("cancelled");
    expect(await appsIn(SPACE)).toMatchObject([{ id: appId, enabled: true }]);
    expect(await appsIn(OTHER)).toEqual([]);
    // Someone else can't stop it.
    expect(kit.apps.transfers.cancel("t1", session(PRIYA))).toBe(false);
  });

  it("reports progress on the space's apps topic", async () => {
    const appId = await withData();
    await kit.call(session(SAM), "apps.copy", { appId, toSpace: OTHER, withData: true, transferId: "t2" });
    const steps = kit.published
      .map((p) => p.event as { topic?: string; data?: { step: string; done: number; total: number } })
      .filter((e) => e.topic === "app.transfer")
      .map((e) => e.data);
    expect(steps.map((s) => s?.step)).toEqual(
      expect.arrayContaining(["files", "data", "installing", "done"]),
    );
    const last = steps.at(-1);
    expect(last?.done).toBe(last?.total);
  });
});
