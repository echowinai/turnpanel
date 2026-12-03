import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiKey, jobToken, session } from "../testing/fakes.js";
import { type AppsKit, PRIYA, SAM, SPACE, setupApps } from "./test-kit.js";

let kit: AppsKit;
beforeEach(() => {
  kit = setupApps();
});
afterEach(() => kit.cleanup());

const BAD_MAIN = "export default function App() { return <div>; }";

describe.skipIf(process.platform === "win32")("what the sandbox can change", () => {
  it("opens files and folders written by apps.write to everyone in the sandbox", async () => {
    const { appId } = (await kit.call(session(SAM), "apps.create", { name: "Modes" })) as { appId: string };
    await kit.call(session(SAM), "apps.write", {
      appId,
      files: [{ path: "bin/tool/run.sh", content: "#!/bin/sh\n" }],
    });
    const root = join(kit.dir, "spaces", SPACE, "folder", "apps", appId);
    const modeOf = (path: string) => statSync(path).mode & 0o777;
    expect(modeOf(root)).toBe(0o777);
    expect(modeOf(join(root, "bin"))).toBe(0o777);
    expect(modeOf(join(root, "bin", "tool"))).toBe(0o777);
    expect(modeOf(join(root, "bin", "tool", "run.sh"))).toBe(0o666);
    expect(modeOf(join(root, "main.jsx"))).toBe(0o666);
  });
});

describe("building an app through the tools", () => {
  it("creates a scaffold, writes files, tests and installs it", async () => {
    const created = (await kit.call(session(SAM), "apps.create", {
      name: "Reading list",
      template: "tracker",
    })) as {
      appId: string;
      files: { path: string }[];
    };
    expect(created.appId).toMatch(/^app_[0-9a-z]{26}$/);
    expect(created.files.map((f) => f.path)).toEqual(["manifest.json", "main.jsx", "db/001_init.sql"]);

    const list = (await kit.call(session(SAM), "apps.list", {})) as {
      items: { id: string; status: string }[];
    };
    expect(list.items).toMatchObject([{ id: created.appId, status: "draft" }]);

    const test = (await kit.call(session(SAM), "apps.test", { appId: created.appId })) as {
      ok: boolean;
      build: { ok: boolean; bytes: number };
      rendered: boolean;
      renderNote: string;
      capabilities: string[];
    };
    expect(test.ok).toBe(true);
    expect(test.build.ok).toBe(true);
    expect(test.rendered).toBe(false);
    expect(test.renderNote).toMatch(/No browser/);
    expect(test.capabilities).toEqual(["storage"]);

    const install = (await kit.call(session(SAM), "apps.install", { appId: created.appId })) as {
      status: string;
    };
    expect(install.status).toBe("installed");
    expect(kit.audit.actions()).toContain("app.installed");
    const after = (await kit.call(session(SAM), "apps.list", {})) as { items: { status: string }[] };
    expect(after.items[0]?.status).toBe("installed");
  });

  it("works for a job or an API key too, since the tools are registry tools", async () => {
    const asJob = jobToken(SAM, SPACE);
    const created = (await kit.call(asJob, "apps.create", { name: "From a harness", template: "blank" })) as {
      appId: string;
    };
    const install = await kit.call(apiKey(SAM, "manage", [SPACE]), "apps.install", { appId: created.appId });
    expect((install as { status: string }).status).toBe("installed");
    await expect(kit.call(apiKey(SAM, "read", [SPACE]), "apps.create", { name: "x" })).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("reports build errors from apps.test and refuses to install a broken app", async () => {
    const { appId } = (await kit.call(session(SAM), "apps.create", { name: "Broken" })) as { appId: string };
    await kit.call(session(SAM), "apps.write", { appId, files: [{ path: "main.jsx", content: BAD_MAIN }] });
    const test = (await kit.call(session(SAM), "apps.test", { appId })) as {
      ok: boolean;
      build: { errors: string[] };
    };
    expect(test.ok).toBe(false);
    expect(test.build.errors.join()).toMatch(/main\.jsx/);
    await expect(kit.call(session(SAM), "apps.install", { appId })).rejects.toThrow(/doesn't build/);
  });

  it("reports manifest problems as soon as it is written", async () => {
    const { appId } = (await kit.call(session(SAM), "apps.create", { name: "Typo" })) as { appId: string };
    const r = (await kit.call(session(SAM), "apps.write", {
      appId,
      files: [
        {
          path: "manifest.json",
          content: JSON.stringify({ id: appId, name: "x", version: "1", runtime: "web" }),
        },
      ],
    })) as { problems: string[] };
    expect(r.problems.join()).toMatch(/version/);
  });

  it("flags accessibility problems that block install, and style ones that don't", async () => {
    const { appId } = (await kit.call(session(SAM), "apps.create", { name: "Lint" })) as { appId: string };
    await kit.call(session(SAM), "apps.write", {
      appId,
      files: [
        {
          path: "main.jsx",
          content: `export default function App() { return <main><img src="x.png" /></main>; }`,
        },
        { path: "style.css", content: "main { background: linear-gradient(red, blue); font-size: 10px; }" },
      ],
    });
    const test = (await kit.call(session(SAM), "apps.test", { appId })) as {
      ok: boolean;
      lint: { rule: string; blocking: boolean }[];
    };
    expect(test.ok).toBe(false);
    expect(test.lint).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rule: "image-alt", blocking: true }),
        expect.objectContaining({ rule: "small-text", blocking: true }),
        expect.objectContaining({ rule: "gradient", blocking: false }),
      ]),
    );
    await expect(kit.call(session(SAM), "apps.install", { appId })).rejects.toThrow(/block install/);
  });

  it("rejects paths that climb out, and symbolic links", async () => {
    const { appId } = (await kit.call(session(SAM), "apps.create", { name: "Paths" })) as { appId: string };
    await expect(
      kit.call(session(SAM), "apps.write", { appId, files: [{ path: "../escape.txt", content: "x" }] }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      kit.call(session(SAM), "apps.write", {
        appId,
        files: [{ path: "node_modules/x/index.js", content: "x" }],
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      kit.call(session(SAM), "apps.write", { appId: "not-an-id", files: [] }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("capabilities and approval", () => {
  it("installs a storage-only app without asking", async () => {
    const { result } = await kit.installed();
    expect(result.status).toBe("installed");
  });

  it("asks when an app wants more than storage, and only a person's approval of that exact manifest counts", async () => {
    const { appId, result } = await kit.installed([], {
      capabilities: ["tools:jobs.start", "net:https://api.example.org"],
    });
    expect(result.status).toBe("needs_approval");
    const asked = (await kit.call(session(SAM), "apps.install", { appId })) as {
      capabilities: { capability: string; description: string; added: boolean }[];
    };
    expect(asked.capabilities.map((c) => c.description)).toEqual(
      expect.arrayContaining([
        "Use the jobs.start tool, with your rights",
        "Fetch pages from https://api.example.org",
      ]),
    );
    // A job or a key can't approve, even with the right hash.
    const hash = result.manifestHash;
    const byJob = (await kit.call(jobToken(SAM, SPACE), "apps.install", { appId, approvedHash: hash })) as {
      status: string;
    };
    expect(byJob.status).toBe("needs_approval");
    // A person approving a different manifest than the one they saw doesn't count either.
    const wrong = (await kit.call(session(SAM), "apps.install", { appId, approvedHash: "0".repeat(32) })) as {
      status: string;
    };
    expect(wrong.status).toBe("needs_approval");
    const ok = (await kit.call(session(SAM), "apps.install", { appId, approvedHash: hash })) as {
      status: string;
    };
    expect(ok.status).toBe("installed");
    expect(
      kit.audit.events
        .filter((e) => e.action === "app.permission_granted")
        .map((e) => e.details?.capability)
        .sort(),
    ).toEqual(["net:https://api.example.org", "tools:jobs.start"]);
  });

  it("asks again, showing the difference, when an update asks for more", async () => {
    const { appId } = await kit.installed();
    const dir = kit.apps.appService.projects.dir(SPACE, appId);
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    manifest.version = "0.2.0";
    manifest.capabilities = ["storage", "tools:jobs.start"];
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    const r = (await kit.call(session(SAM), "apps.install", { appId })) as {
      status: string;
      updated: boolean;
      capabilities: { capability: string; added: boolean }[];
    };
    expect(r.status).toBe("needs_approval");
    expect(r.updated).toBe(true);
    expect(r.capabilities.find((c) => c.capability === "tools:jobs.start")?.added).toBe(true);
    expect(kit.apps.appService.store(SPACE).get(appId)?.version).toBe("0.1.0");
  });

  it("rejects tools: capabilities for tools apps can't call", async () => {
    const created = (await kit.call(session(SAM), "apps.create", { name: "Greedy" })) as { appId: string };
    const r = (await kit.call(session(SAM), "apps.write", {
      appId: created.appId,
      files: [
        {
          path: "manifest.json",
          content: JSON.stringify({
            id: created.appId,
            name: "Greedy",
            version: "1.0.0",
            runtime: "web",
            capabilities: ["tools:spaces.create"],
          }),
        },
      ],
    })) as { problems: string[] };
    expect(r.problems.join()).toMatch(/spaces\.create isn't a tool apps can call/);
    await expect(kit.call(session(SAM), "apps.install", { appId: created.appId })).rejects.toThrow(
      /can't be installed yet/,
    );
  });

  it("records an update with its capability difference", async () => {
    const { appId } = await kit.installed();
    const dir = kit.apps.appService.projects.dir(SPACE, appId);
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    manifest.version = "0.2.0";
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    await kit.call(session(SAM), "apps.install", { appId });
    const updated = kit.audit.events.find((e) => e.action === "app.updated");
    expect(updated?.details).toMatchObject({ from: "0.1.0", to: "0.2.0", added: [], removed: [] });
  });
});

describe("files an app may read", () => {
  it("follow the granted paths only", async () => {
    const { appId, result } = await kit.installed([], { capabilities: ["files:/space/notes"] });
    await kit.call(session(SAM), "apps.install", { appId, approvedHash: result.manifestHash });
    const app = { caller: "app" as const, personId: SAM, spaces: [SPACE], appId, origin: "local" as const };
    const may = (path: string, mode: "read" | "write") =>
      kit.apps.appService.mayAccessFiles(app, SPACE, path, mode);
    expect(may("/space/notes/today.md", "read")).toBe(true);
    expect(may("/space/notes", "read")).toBe(true);
    expect(may("/space/notes-private/a.md", "read")).toBe(false);
    expect(may("/space/notes/../secrets/a", "read")).toBe(false);
    expect(may("/space/notes/today.md", "write")).toBe(false);
  });
});

describe("migrations and uninstall", () => {
  it("applies db/ migrations on install and again on update, keeping data", async () => {
    const { appId } = await kit.installed();
    const db = kit.apps.appService.appDatabase(SPACE, appId);
    await db.exec("insert into items (title) values ('keep me')");
    const dir = kit.apps.appService.projects.dir(SPACE, appId);
    writeFileSync(join(dir, "db", "002_tags.sql"), "alter table items add column tag text;");
    await kit.call(session(SAM), "apps.install", { appId });
    expect((await db.query("select title, tag from items")).rows).toEqual([{ title: "keep me", tag: null }]);
    expect((await db.info()).version).toBe(2);
  });

  it("rolls back and keeps the old version when a migration fails", async () => {
    const { appId } = await kit.installed();
    const dir = kit.apps.appService.projects.dir(SPACE, appId);
    writeFileSync(join(dir, "db", "002_bad.sql"), "alter table nothing add column x;");
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    manifest.version = "0.2.0";
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    await expect(kit.call(session(SAM), "apps.install", { appId })).rejects.toThrow(/rolled back/);
    expect(kit.apps.appService.store(SPACE).get(appId)?.version).toBe("0.1.0");
    expect((await kit.apps.appService.appDatabase(SPACE, appId).info()).version).toBe(1);
  });

  it("deletes the database and each person's values on uninstall, and ends open sessions", async () => {
    const { appId } = await kit.installed();
    const sam = kit.open(SAM, appId);
    await kit.apps.bridge.call(kit.principal(SAM), sam.token, "storage.set", {
      scope: "person",
      key: "k",
      value: 1,
    });
    await kit.apps.bridge.call(kit.principal(SAM), sam.token, "db.exec", {
      sql: "insert into items (title) values ('x')",
    });
    const dbFile = join(kit.dir, "spaces", SPACE, "apps", `${appId}.sqlite`);
    expect(existsSync(dbFile)).toBe(true);
    await kit.call(session(SAM), "apps.uninstall", { appId });
    expect(existsSync(dbFile)).toBe(false);
    expect(kit.db.get("select count(*) as n from app_person_storage")).toEqual({ n: 0 });
    expect(kit.audit.actions()).toContain("app.uninstalled");
    await expect(
      kit.apps.bridge.call(kit.principal(SAM), sam.token, "storage.get", { key: "k" }),
    ).rejects.toMatchObject({ code: "conflict" });
    // The files stay unless asked for, and the app is a draft again.
    expect(kit.apps.appService.projects.exists(SPACE, appId)).toBe(true);
  });

  it("is for a signed-in person only", async () => {
    const { appId } = await kit.installed();
    await expect(kit.call(apiKey(SAM, "manage", [SPACE]), "apps.uninstall", { appId })).rejects.toMatchObject(
      { code: "forbidden" },
    );
    await expect(kit.call(session(PRIYA), "apps.uninstall", { appId })).resolves.toBeDefined();
  });
});

describe("the Home app", () => {
  it("is each person's own, one per space, replaced by the next and cleared with null", async () => {
    const first = (await kit.installed()).appId;
    const second = (await kit.installed()).appId;
    expect(await kit.call(session(SAM), "apps.home", {})).toEqual({ appId: null });
    expect(await kit.call(session(SAM), "apps.setHome", { appId: first })).toEqual({ appId: first });
    expect(await kit.call(session(SAM), "apps.setHome", { appId: second })).toEqual({ appId: second });
    expect(await kit.call(session(SAM), "apps.home", {})).toEqual({ appId: second });
    // Priya's view of the space is her own.
    expect(await kit.call(session(PRIYA), "apps.home", {})).toEqual({ appId: null });
    expect(await kit.call(session(SAM), "apps.setHome", { appId: null })).toEqual({ appId: null });
    expect(await kit.call(session(SAM), "apps.home", {})).toEqual({ appId: null });
  });

  it("must be installed and on, and uninstalling it clears it", async () => {
    const { appId } = await kit.installed();
    await expect(
      kit.call(session(SAM), "apps.setHome", { appId: "app_00000000000000000000000000" }),
    ).rejects.toMatchObject({ code: "not_found" });
    await kit.call(session(SAM), "apps.setHome", { appId });
    await kit.call(session(PRIYA), "apps.setHome", { appId });
    await kit.call(session(SAM), "apps.uninstall", { appId });
    expect(await kit.call(session(SAM), "apps.home", {})).toEqual({ appId: null });
    expect(await kit.call(session(PRIYA), "apps.home", {})).toEqual({ appId: null });
    const other = (await kit.installed()).appId;
    kit.db.run("update apps set enabled = 0 where id = ?", [other]);
    await expect(kit.call(session(SAM), "apps.setHome", { appId: other })).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("is for a signed-in person, not a key or a job", async () => {
    await expect(kit.call(apiKey(SAM, "read", [SPACE]), "apps.home", {})).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(kit.call(jobToken(SAM, SPACE, "job_one"), "apps.home", {})).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});

describe("apps.open", () => {
  it("shows an installed app in the calling job at one of its views", async () => {
    const { appId } = await kit.installed();
    const r = await kit.call(jobToken(SAM, SPACE, "job_one"), "apps.open", { appId, view: "main" });
    expect(r).toEqual({ surfaceId: "srf_x", seen: true });
    expect(kit.shown).toEqual([{ jobId: "job_one", appId, view: "main", props: undefined, spaceId: SPACE }]);
    await expect(
      kit.call(jobToken(SAM, SPACE, "job_one"), "apps.open", { appId, view: "nope" }),
    ).rejects.toThrow(/no view called nope/);
    await expect(kit.call(session(SAM), "apps.open", { appId })).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("an app's icon", () => {
  const SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#36c"/></svg>';
  const iconOf = async (appId: string) =>
    (
      (await kit.call(session(SAM), "apps.list", {})) as {
        items: { id: string; iconUrl?: string | null }[];
      }
    ).items.find((a) => a.id === appId)?.iconUrl;

  it("installs with an icon.svg and exposes its url", async () => {
    const { appId } = await kit.installed([{ path: "icon.svg", content: SVG }], { icon: "icon.svg" });
    expect(await iconOf(appId)).toMatch(new RegExp(`^/app-icon/${SPACE}/${appId}\\?v=\\d+$`));
  });

  it("has no icon url when the manifest names none", async () => {
    const { appId } = await kit.installed();
    expect(await iconOf(appId)).toBeNull();
  });

  it.each([
    ["a script", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
    ["an event handler", '<svg xmlns="http://www.w3.org/2000/svg" onload="x()"></svg>'],
    ["a link out", '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.org/a.png"/></svg>'],
    ["not an svg", "<html><body>hi</body></html>"],
    ["too big", `<svg xmlns="http://www.w3.org/2000/svg"><!-- ${"x".repeat(65 * 1024)} --></svg>`],
  ])("refuses an icon that is %s", async (_why, content) => {
    await expect(kit.installed([{ path: "icon.svg", content }], { icon: "icon.svg" })).rejects.toThrow(
      /icon/,
    );
  });

  it("refuses an icon that is missing or not an svg file", async () => {
    await expect(kit.installed([], { icon: "icon.svg" })).rejects.toThrow(/icon.svg doesn't exist/);
    await expect(kit.installed([{ path: "icon.png", content: "x" }], { icon: "icon.png" })).rejects.toThrow(
      /svg/i,
    );
  });
});
