import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AnyTool, backupRestoreTools, type Principal } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { createApp } from "../http/app.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database, MEMORY_PATH } from "../storage/database.js";
import { apiKey, FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { HostArea } from "./areas.js";
import { type RestoredMark, RestoreService } from "./restore.js";
import { mountBackupDownload } from "./routes.js";
import { ALPHA, BETA, backupsKit, SNAPSHOT } from "./test-kit.js";
import { registerBackupRestoreTools } from "./tools.js";

const TOOLS = (Object.values(backupRestoreTools) as unknown[]).filter(
  (t): t is AnyTool => typeof t === "object" && t !== null && "exposure" in t && "input" in t,
);

function setup() {
  const kit = backupsKit();
  const root = mkdtempSync(join(tmpdir(), "tp-backup-tools-"));
  const folder = join(root, "folder");
  mkdirSync(folder);
  // Owner: everything. Ada: admin of Alpha only. Ben: a member of Alpha. Cy: admin of Beta.
  const facts = new FakeFacts()
    .person("usr_owner", "owner")
    .person("usr_ada", "member")
    .person("usr_ben", "member")
    .person("usr_cy", "member")
    .space(ALPHA)
    .space(BETA)
    .member("usr_ada", ALPHA, "admin")
    .member("usr_ben", ALPHA, "member")
    .member("usr_cy", BETA, "admin");
  const broker = new Broker(facts);
  const audit = new MemoryAudit();
  const registry = new ToolRegistry(broker, audit, TOOLS);
  const marks = new Map<string, RestoredMark>();
  const restore = new RestoreService({
    browser: kit.browser,
    space: (id) =>
      id === ALPHA ? { id, name: "Alpha", kind: "regular", sandbox: "container", running: true } : undefined,
    ensureRunning: async () => {},
    area: () => new HostArea(folder, "space"),
    importer: {
      importNew: async () => ({ spaceId: "spc_restored" }),
      importInPlace: async () => {},
    },
    archiver: { setAside: async () => ({ spaceId: "spc_aside" }), putBack: async () => {} },
    db: Database.open(MEMORY_PATH, { kind: "cluster" }),
    nodeId: "node_here",
    marks: {
      set: (id, m) => void marks.set(id, m),
      resume: (id) => {
        const m = marks.get(id);
        if (!m?.paused) return false;
        marks.set(id, { ...m, paused: false });
        return true;
      },
      paused: () => [...marks].filter(([, m]) => m.paused).map(([id]) => id),
    },
    stagingDir: join(root, "staging"),
    removeStaging: async () => {},
  });
  registerBackupRestoreTools(registry, {
    browser: kit.browser,
    restore,
    roles: {
      isOrgAdmin: (p) => broker.isWorkspaceAdmin(p),
      spaceRole: (p, s) => broker.effectiveSpaceRole(p, s),
    },
  });
  const call = (principal: Principal, tool: string, input: unknown) =>
    registry.call({ principal, tool, input });
  const browse = (person: string, spaceId: string) =>
    call(session(person), "backups.snapshot.browse", { snapshotId: SNAPSHOT.id, spaceId, path: "/space" });
  return { kit, registry, audit, call, browse, restore, marks, folder };
}

describe("who sees restore points (backups.md section 7)", () => {
  it("lets organization admins see every space and a space's admins only theirs", async () => {
    const { browse } = setup();
    await expect(browse("usr_owner", ALPHA)).resolves.toMatchObject({ path: "/space" });
    await expect(browse("usr_owner", BETA)).resolves.toMatchObject({ path: "/space" });
    await expect(browse("usr_ada", ALPHA)).resolves.toMatchObject({ path: "/space" });
    await expect(browse("usr_ada", BETA)).rejects.toMatchObject({ code: "forbidden" });
    await expect(browse("usr_cy", BETA)).resolves.toMatchObject({ path: "/space" });
  });

  it("shows members nothing", async () => {
    const { browse, call } = setup();
    await expect(browse("usr_ben", ALPHA)).rejects.toMatchObject({
      code: "forbidden",
      message: /Ask one of them/,
    });
    await expect(
      call(session("usr_ben"), "backups.restore.files", {
        snapshotId: SNAPSHOT.id,
        spaceId: ALPHA,
        paths: ["/space/notes.md"],
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("needs a key with manage scope that covers the space", async () => {
    const { call } = setup();
    const input = { snapshotId: SNAPSHOT.id, spaceId: ALPHA, path: "/space" };
    await expect(
      call(apiKey("usr_owner", "read", [ALPHA]), "backups.snapshot.browse", input),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      call(apiKey("usr_owner", "manage", [BETA]), "backups.snapshot.browse", input),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      call(apiKey("usr_owner", "manage", [ALPHA]), "backups.snapshot.browse", input),
    ).resolves.toBeTruthy();
  });

  it("lets a space's admins restore their space as new, and only organization admins replace one", async () => {
    const { call, restore } = setup();
    const input = { snapshotId: SNAPSHOT.id, spaceId: ALPHA };
    const made = (await call(session("usr_ada"), "backups.restore.space", { ...input, mode: "new" })) as {
      restoreId: string;
    };
    await expect(restore.settled(made.restoreId)).resolves.toMatchObject({
      state: "done",
      result: { spaceId: "spc_restored" },
    });
    await expect(
      call(session("usr_ada"), "backups.restore.space", { ...input, mode: "replace" }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    const replaced = (await call(session("usr_owner"), "backups.restore.space", {
      ...input,
      mode: "replace",
    })) as { restoreId: string };
    await expect(restore.settled(replaced.restoreId)).resolves.toMatchObject({
      state: "done",
      result: { setAsideSpaceId: "spc_aside" },
    });
  });

  it("shows a restore's status to whoever started it and organization admins only", async () => {
    const { call, restore } = setup();
    const started = (await call(session("usr_ada"), "backups.restore.files", {
      snapshotId: SNAPSHOT.id,
      spaceId: ALPHA,
      paths: ["/space/notes.md"],
    })) as { restoreId: string };
    await restore.settled(started.restoreId);
    await expect(
      call(session("usr_ada"), "backups.restore.status", { restoreId: started.restoreId }),
    ).resolves.toMatchObject({
      state: "done",
    });
    await expect(
      call(session("usr_owner"), "backups.restore.status", { restoreId: started.restoreId }),
    ).resolves.toBeTruthy();
    await expect(
      call(session("usr_cy"), "backups.restore.status", { restoreId: started.restoreId }),
    ).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

describe("audit (audit.md section 3)", () => {
  it("records browsing, downloading and every restore with the restore point and who", async () => {
    const { call, audit, browse, restore } = setup();
    await browse("usr_ada", ALPHA);
    await call(session("usr_ada"), "backups.snapshot.download", {
      snapshotId: SNAPSHOT.id,
      spaceId: ALPHA,
      path: "/space/notes.md",
    });
    const started = (await call(session("usr_ada"), "backups.restore.files", {
      snapshotId: SNAPSHOT.id,
      spaceId: ALPHA,
      paths: ["/space/notes.md"],
    })) as { restoreId: string };
    await restore.settled(started.restoreId);
    const actions = audit.actions().filter((a) => a !== "tool.called");
    expect(actions).toEqual(["backup.browsed", "backup.downloaded", "backup.restored"]);
    const restored = audit.events.find((e) => e.action === "backup.restored");
    expect(restored).toMatchObject({
      outcome: "success",
      actor: { id: "usr_ada" },
      target: { type: "space", id: ALPHA },
      details: { kind: "files", snapshotId: SNAPSHOT.id, paths: ["/space/notes.md"] },
    });
    // A member's refused attempt is the broker's or the handler's denial, never a restore event.
    await expect(browserDenied(call)).rejects.toBeTruthy();
    expect(audit.actions().filter((a) => a === "backup.restored")).toHaveLength(1);
  });

  it("records a failed restore as a failure, with the reason", async () => {
    const { call, audit, restore } = setup();
    const started = (await call(session("usr_owner"), "backups.restore.files", {
      snapshotId: SNAPSHOT.id,
      spaceId: ALPHA,
      paths: ["/space/not-in-the-backup.md"],
    })) as { restoreId: string };
    await expect(restore.settled(started.restoreId)).resolves.toMatchObject({ state: "failed" });
    expect(audit.events.find((e) => e.action === "backup.restored")).toMatchObject({
      outcome: "failure",
      reason: "not_found",
    });
  });
});

function browserDenied(call: (p: Principal, t: string, i: unknown) => Promise<unknown>) {
  return call(session("usr_ben"), "backups.snapshot.browse", {
    snapshotId: SNAPSHOT.id,
    spaceId: ALPHA,
    path: "/",
  });
}

describe("GET /api/v1/backups/snapshots/<id>/download (backups.md section 7.1)", () => {
  function app() {
    const s = setup();
    const people: Record<string, Principal> = { owner: session("usr_owner"), ben: session("usr_ben") };
    const http = createApp({
      registry: s.registry,
      auth: { authenticate: async (h) => people[h.get("authorization") ?? ""] ?? null },
      trustedProxies: () => [],
      mount: (a) => mountBackupDownload(a, { registry: s.registry, browser: s.kit.browser }),
    });
    const get = (who: string, query: string) =>
      http.request(
        `/api/v1/backups/snapshots/${SNAPSHOT.id}/download?${query}`,
        { headers: { authorization: who } },
        {
          listener: "direct",
          remoteAddress: "127.0.0.1",
        },
      );
    return { ...s, get };
  }

  it("streams a file from restic dump, previewing it inline when asked", async () => {
    const { get } = app();
    const res = await get("owner", `space=${ALPHA}&path=/work/app/report.pdf&inline=1`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toBe("inline; filename*=UTF-8''report.pdf");
    expect(res.headers.get("content-length")).toBe("25");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(await res.text()).toBe("%PDF-1.7 fictional report");
  });

  it("downloads what doesn't preview, and a folder as a zip", async () => {
    const { get } = app();
    const code = await get("owner", `space=${ALPHA}&path=/work/app/index.ts&inline=1`);
    expect(code.headers.get("content-disposition")).toMatch(/^attachment;/);
    const folder = await get("owner", `space=${ALPHA}&path=/work/app`);
    expect(folder.headers.get("content-type")).toBe("application/zip");
    expect(folder.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''app.zip");
    expect(await folder.text()).toMatch(/^PK-FAKE-ZIP/);
  });

  it("refuses members, people signed out and incomplete requests", async () => {
    const { get } = app();
    expect((await get("ben", `space=${ALPHA}&path=/space/notes.md`)).status).toBe(403);
    expect((await get("nobody", `space=${ALPHA}&path=/space/notes.md`)).status).toBe(401);
    expect((await get("owner", `space=${ALPHA}`)).status).toBe(400);
    expect((await get("owner", `space=${ALPHA}&path=/space/missing.md`)).status).toBe(404);
  });
});
