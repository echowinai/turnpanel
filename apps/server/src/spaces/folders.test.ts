import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AnyTool, spaceTools } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import {
  checkShare,
  listHostDirectory,
  registerFolderTools,
  type SpaceFolders,
  shareRisk,
} from "./folders.js";

const root = mkdtempSync(join(tmpdir(), "tp-share-"));
const home = join(root, "home", "sam");
const data = join(root, "data");
const project = join(home, "Projects", "site");
for (const d of [home, data, project, join(data, "spaces")]) mkdirSync(d, { recursive: true });
const opts = { dataDir: data, home };

describe("checkShare", () => {
  it("accepts a project folder inside the home folder and returns its real path", () => {
    expect(checkShare(project, opts)).toMatch(/site$/);
  });

  it("resolves symbolic links first, so a link can't hide what it points at", () => {
    const link = join(root, "innocent");
    symlinkSync(data, link);
    expect(shareRisk(checkShare(link, opts), opts)).toMatch(/TurnPanel's own data folder/);
    const toHome = join(root, "to-home");
    symlinkSync(home, toHome);
    expect(shareRisk(checkShare(toHome, opts), opts)).toMatch(/home folder/);
  });

  it("refuses only the file system root (and system folders), and names the risk of the rest", () => {
    expect(() => checkShare("/", opts)).toThrow(/root of the file system/);
    const risk = (p: string) => shareRisk(checkShare(p, opts), opts);
    expect(risk(home)).toMatch(/your home folder/);
    expect(risk(join(root, "home"))).toMatch(/holds your home folder/);
    expect(risk(data)).toMatch(/TurnPanel's own data folder/);
    expect(risk(join(data, "spaces"))).toMatch(/inside TurnPanel's own data folder/);
    expect(risk(project)).toBeNull();
  });

  it("names the risk of a folder that holds TurnPanel's data folder", () => {
    const app = join(home, "Elsewhere", "app");
    const appData = join(app, ".data");
    mkdirSync(appData, { recursive: true });
    const withData = { dataDir: appData, home };
    expect(shareRisk(checkShare(app, withData), withData)).toMatch(/holds TurnPanel's own data folder/);
  });

  // /etc and /usr must exist on the machine running the test, which a Windows host does not have.
  it.skipIf(process.platform === "win32")("refuses system folders", () => {
    for (const p of ["/etc", "/usr", "/usr/bin"])
      expect(() => checkShare(p, { ...opts, platform: "linux" })).toThrow(/system folder|root/);
  });

  it("refuses a path that is relative, missing or a file", () => {
    expect(() => checkShare("Projects/site", opts)).toThrow(/full path/);
    expect(() => checkShare(join(root, "nope"), opts)).toThrow(/no folder/);
    const file = join(project, "a.txt");
    writeFileSync(file, "x");
    expect(() => checkShare(file, opts)).toThrow(/is a file/);
  });

  it("says forbidden for what it refuses, with what to do", () => {
    try {
      checkShare("/", opts);
      expect.unreachable();
    } catch (e) {
      expect(e).toMatchObject({ code: "forbidden" });
      expect((e as Error).message).toContain("Share a folder of its own");
    }
  });
});

describe("listHostDirectory", () => {
  const files = join(project, "readme.txt");
  writeFileSync(files, "not a folder");
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(join(project, ".git"), { recursive: true });
  mkdirSync(join(project, "Assets"), { recursive: true });

  it("starts in the home folder and lists folder names only, sorted, without dot folders", () => {
    const home_ = listHostDirectory({}, opts);
    expect(home_.path).toMatch(/sam$/);
    expect(home_.roots[0]).toMatchObject({ label: "Home" });
    const inProject = listHostDirectory({ path: project }, opts);
    expect(inProject.entries.map((e) => e.name)).toEqual(["Assets", "src"]);
    expect(inProject.parent).toMatch(/Projects$/);
    expect(inProject.shareable).toBe(true);
  });

  it("shows dot folders when asked", () => {
    const names = listHostDirectory({ path: project, showHidden: true }, opts).entries.map((e) => e.name);
    expect(names).toContain(".git");
  });

  it("says what sharing the home folder would expose, and nothing for a project folder", () => {
    expect(listHostDirectory({ path: home }, opts)).toMatchObject({
      shareable: true,
      risk: expect.stringMatching(/your home folder/),
    });
    expect(listHostDirectory({ path: project }, opts).risk).toBeUndefined();
  });

  it("lists and opens TurnPanel's data folder, marked with its risk, with a way back up", () => {
    const top = listHostDirectory({ path: root }, opts);
    expect(top.entries.find((e) => e.name === "data")).toMatchObject({
      shareable: true,
      risk: expect.stringMatching(/TurnPanel's own data folder/),
    });
    // On a Linux server the data folder is also the service account's home, where the picker starts.
    const inside = listHostDirectory({ path: data }, { dataDir: data, home: data });
    expect(inside.parent).toBe(realpathSync(root));
    expect(inside.entries.map((e) => e.name)).toContain("spaces");
  });

  it("refuses system folders, relative paths, files and missing folders", () => {
    // The /etc check needs a real /etc, which a Windows host does not have.
    if (process.platform !== "win32")
      expect(() => listHostDirectory({ path: "/etc" }, { ...opts, platform: "linux" })).toThrow(
        /system folder/,
      );
    expect(() => listHostDirectory({ path: "relative" }, opts)).toThrow(/full path/);
    expect(() => listHostDirectory({ path: files }, opts)).toThrow(/is a file/);
    expect(() => listHostDirectory({ path: join(project, "nope") }, opts)).toThrow(/no folder/);
  });
});

describe("space.folders.add", () => {
  const app = join(home, "Shared", "app");
  const appData = join(app, ".data");
  mkdirSync(appData, { recursive: true });
  const facts = new FakeFacts()
    .person("usr_sam", "admin")
    .person("usr_priya", "member")
    .space("spc_alpha")
    .member("usr_sam", "spc_alpha", "admin")
    .member("usr_priya", "spc_alpha", "admin");
  const added: string[] = [];
  const registry = new ToolRegistry(
    new Broker(facts),
    new MemoryAudit(),
    (Object.values(spaceTools) as unknown[]).filter(
      (t): t is AnyTool => typeof t === "object" && t !== null && "exposure" in t,
    ),
  );
  registerFolderTools(registry, {
    folders: {
      add: async (_space: string, input: { hostPath: string }) => {
        added.push(input.hostPath);
        return { id: "fld_1", hostPath: input.hostPath, mountName: "app", mode: "ro" };
      },
    } as unknown as SpaceFolders,
    browse: { dataDir: appData, home },
    isWorkspaceAdmin: (id) => facts.workspaceRole(id) === "admin",
  });
  const add = (personId: string, extra: Record<string, unknown> = {}, hostPath = app) =>
    registry.call({
      principal: session(personId),
      tool: "space.folders.add",
      input: { hostPath, mode: "ro", ...extra },
      space: "spc_alpha",
    });

  it("lets only an organization admin share a risky folder, and only once they confirm the risk", async () => {
    await expect(add("usr_priya", { acknowledgeRisk: true })).rejects.toThrow(/Only an organization admin/);
    await expect(add("usr_sam")).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "risk_unacknowledged", risk: expect.stringMatching(/data folder/) },
    });
    expect(added).toEqual([]);
    await add("usr_sam", { acknowledgeRisk: true });
    expect(added).toEqual([app]);
    // Inside the data folder and the data folder itself go the same way.
    await add("usr_sam", { acknowledgeRisk: true }, appData);
    expect(added).toEqual([app, appData]);
  });

  it("shares a plain project folder with no confirmation, for any space admin", async () => {
    const plain = join(home, "Shared", "plain");
    mkdirSync(plain, { recursive: true });
    await add("usr_priya", {}, plain);
    expect(added).toContain(plain);
  });
});
