import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appRuntimeId } from "./build.js";
import { type AppsKit, SAM, SPACE, setupApps } from "./test-kit.js";

let kit: AppsKit;
beforeEach(() => {
  kit = setupApps();
});
afterEach(() => kit.cleanup());

const buildDir = (appId: string) => join(kit.dir, "spaces", SPACE, "apps", `${appId}.build`);
const record = (appId: string) =>
  JSON.parse(readFileSync(join(buildDir(appId), "build.json"), "utf8")) as Record<string, unknown>;
const writeRecord = (appId: string, r: Record<string, unknown>) =>
  writeFileSync(join(buildDir(appId), "build.json"), JSON.stringify(r));
/** As if it had been installed by a server with an older SDK. */
const ageBuild = (appId: string, drop: string[] = []) => {
  const r: Record<string, unknown> = { ...record(appId), runtime: "older-runtime" };
  for (const k of drop) delete r[k];
  writeRecord(appId, r);
};
const rebuilt = () =>
  kit.published.filter((p) => (p.event as { data?: { rebuilt?: boolean } }).data?.rebuilt === true);

describe("refreshing an installed app's build onto the current runtime", () => {
  it("records the runtime and the sources each install was built with", async () => {
    const { appId } = await kit.installed();
    const r = record(appId);
    expect(r.runtime).toBe(appRuntimeId());
    expect((r.sources as { files: string[] }).files).toContain("main.jsx");
    expect(kit.apps.appService.buildIsStale(SPACE, appId)).toBe(false);
    expect(await kit.apps.appService.refreshBuild(SPACE, appId)).toBe("current");
  });

  it("rebuilds the installed source on the new runtime and tells open pages, keeping grants and data", async () => {
    const { appId } = await kit.installed();
    const db = kit.apps.appService.appDatabase(SPACE, appId);
    await db.exec("insert into items (title) values ('keep me')");
    const grants = kit.apps.appService.store(SPACE).get(appId)?.grants;
    ageBuild(appId);
    expect(kit.apps.appService.buildIsStale(SPACE, appId)).toBe(true);
    expect(await kit.apps.appService.refreshBuild(SPACE, appId)).toBe("rebuilt");
    expect(record(appId).runtime).toBe(appRuntimeId());
    expect(rebuilt()).toHaveLength(1);
    expect(kit.apps.appService.store(SPACE).get(appId)?.grants).toEqual(grants);
    expect((await db.query("select title from items")).rows).toEqual([{ title: "keep me" }]);
  });

  it("leaves the build alone when the app was edited since it was installed", async () => {
    const { appId } = await kit.installed();
    ageBuild(appId);
    const before = readFileSync(join(buildDir(appId), "index.html"), "utf8");
    const dir = kit.apps.appService.projects.dir(SPACE, appId);
    writeFileSync(
      join(dir, "main.jsx"),
      "export default function App() { return <main>Not installed yet</main>; }",
    );
    expect(await kit.apps.appService.refreshBuild(SPACE, appId)).toBe("source-changed");
    expect(readFileSync(join(buildDir(appId), "index.html"), "utf8")).toBe(before);
    expect(record(appId).runtime).toBe("older-runtime");
    expect(rebuilt()).toHaveLength(0);
  });

  it("treats a manifest edited since install as a change", async () => {
    const { appId } = await kit.installed();
    ageBuild(appId);
    const dir = kit.apps.appService.projects.dir(SPACE, appId);
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...manifest, version: "0.2.0" }));
    expect(await kit.apps.appService.refreshBuild(SPACE, appId)).toBe("source-changed");
  });

  it("refreshes a build made before sources were recorded only when no file is newer than it", async () => {
    const { appId } = await kit.installed();
    ageBuild(appId, ["runtime", "sources"]);
    const dir = kit.apps.appService.projects.dir(SPACE, appId);
    const past = new Date(Date.now() - 60_000);
    for (const f of ["manifest.json", "main.jsx", "db/001_init.sql"]) utimesSync(join(dir, f), past, past);
    // An edit after the build: not refreshed.
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(dir, "main.jsx"), later, later);
    expect(await kit.apps.appService.refreshBuild(SPACE, appId)).toBe("source-changed");
    utimesSync(join(dir, "main.jsx"), past, past);
    expect(await kit.apps.appService.refreshBuild(SPACE, appId)).toBe("rebuilt");
    expect(record(appId).runtime).toBe(appRuntimeId());
  });

  it("starts the refresh when someone opens an app built on an older runtime", async () => {
    const { appId } = await kit.installed();
    ageBuild(appId);
    const first = kit.open(SAM, appId);
    expect(first.contentUrl).toContain("/app-content/");
    await expect.poll(() => record(appId).runtime).toBe(appRuntimeId());
    expect(rebuilt()).toHaveLength(1);
    // Opening again finds it current and does nothing more.
    kit.open(SAM, appId);
    expect(await kit.apps.appService.refreshBuild(SPACE, appId)).toBe("current");
    expect(rebuilt()).toHaveLength(1);
  });

  it("opens the new build at once on the first open after an update, instead of the old one and then the new", async () => {
    const { appId } = await kit.installed();
    const before = record(appId).buildId as string;
    ageBuild(appId);
    const opened = await kit.apps.bridge.openCurrent(kit.principal(SAM), SPACE, appId);
    const now = record(appId).buildId as string;
    expect(record(appId).runtime).toBe(appRuntimeId());
    expect(opened.contentUrl.endsWith(`/${now}`)).toBe(true);
    // The build id is the page's digest, so a runtime that changes the page changes it; this one may not.
    if (now !== before) expect(opened.contentUrl).not.toContain(before);
  });

  it("keeps the last build when the rebuild fails, and doesn't run it again on every open", async () => {
    const { appId } = await kit.installed();
    ageBuild(appId);
    const service = kit.apps.appService as unknown as { build(...args: unknown[]): Promise<unknown> };
    const build = vi
      .spyOn(service, "build")
      .mockResolvedValue({ ok: false, errors: ["The npm registry didn't answer."], warnings: [] });
    const first = await kit.apps.bridge.openCurrent(kit.principal(SAM), SPACE, appId);
    expect(first.contentUrl.endsWith(`/${record(appId).buildId as string}`)).toBe(true);
    for (let i = 0; i < 4; i++) await kit.apps.bridge.openCurrent(kit.principal(SAM), SPACE, appId);
    expect(await kit.apps.appService.refreshBuild(SPACE, appId)).toBe("failed");
    expect(build).toHaveBeenCalledTimes(1);
    expect(record(appId).runtime).toBe("older-runtime");
  });
});
