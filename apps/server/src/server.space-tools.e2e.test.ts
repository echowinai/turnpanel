import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { HarnessAccounts } from "./harnesses/accounts/store.js";
import { buildGuestBinary, findGo } from "./runtime/guest-test-binary.js";
import { HostProcessRuntime } from "./runtime/host-process-runtime.js";
import { loadOrCreateWorkspaceDataKey } from "./secrets/workspace-key.js";
import { TerminalService } from "./terminal/service.js";
import { FAKE_CAPABILITIES, FakeHarness, settle } from "./testing/fake-harness.js";
import { jobToken } from "./testing/fakes.js";
import { type OwnerServer, startOwnerServer, waitFor } from "./testing/owner-server.js";

/**
 * Space tools on a regular space whose guest agent is the real tp-guest binary (host mode): shared folders,
 * terminals, settings, jobs and deleting. Needs Go to build the agent.
 */

vi.setConfig({ testTimeout: 60_000 });

const go = findGo();
const harness = new FakeHarness("pi", { ...FAKE_CAPABILITIES, compaction: true });
const backgroundHarness = new FakeHarness("codex", FAKE_CAPABILITIES);
const nodeSecretKey = Buffer.alloc(32, 51);
let owner: OwnerServer;
let runtime: HostProcessRuntime;
let spaceId = "";
let priyaCookie = "";

interface ToolBody {
  code?: string;
  message?: string;
  [key: string]: unknown;
}

const asPriya = async (name: string, input: unknown = {}, space?: string) => {
  const res = await fetch(
    `${owner.server.url}${space ? `/api/v1/spaces/${space}/tools/${name}` : `/api/v1/tools/${name}`}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", origin: owner.server.url, cookie: priyaCookie },
      body: JSON.stringify(input),
    },
  );
  return { status: res.status, body: (await res.json()) as ToolBody };
};

const runningStatus = async () =>
  (await owner.tool<{ status: string }>("spaces.get", {}, spaceId)).body.status;

describe.skipIf(!go)("space tools on a host-process space", () => {
  beforeAll(async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "tp-space-tools-"));
    runtime = new HostProcessRuntime({
      baseDir: join(dataDir, "runtime"),
      guestBinary: buildGuestBinary(go as string, mkdtempSync(join(tmpdir(), "tp-guest-bin-"))),
    });
    owner = await startOwnerServer({
      dataDir,
      secretKey: nodeSecretKey,
      server: {
        runtime,
        learningDebounceMs: 0,
        adapters: () =>
          new Map([
            ["pi", harness],
            ["codex", backgroundHarness],
          ]),
      },
    });
    const created = await owner.tool<{ id: string }>("spaces.create", { name: "Field notes" });
    spaceId = created.body.id;
    await waitFor(async () => (await runningStatus()) === "running", 20_000, "the space to run");

    // A second person who may only look.
    const invite = await owner.tool<{ link: string }>("people.invite", {
      email: "priya@example.org",
      role: "member",
      spaces: [{ spaceId, role: "viewer" }],
    });
    const token =
      new URL(invite.body.link, "http://x").searchParams.get("token") ?? invite.body.link.split("/").pop();
    await owner.api("/api/v1/invitations/accept", {
      token,
      name: "Priya Shah",
      password: "marigold-harbour-77-lamp",
    });
    const res = await owner.api("/api/auth/sign-in/email", {
      email: "priya@example.org",
      password: "marigold-harbour-77-lamp",
    });
    priyaCookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  }, 90_000);

  afterAll(async () => {
    await owner?.server.stop();
  });

  describe("shared host folders", () => {
    const shared = mkdtempSync(join(tmpdir(), "tp-shared-"));
    const writable = mkdtempSync(join(tmpdir(), "tp-writable-"));
    let roId = "";
    let rwId = "";
    writeFileSync(join(shared, "hello.txt"), "hello from the host");

    it("shares a folder read-only into the runtime and restarts the space to apply it", async () => {
      const added = await owner.tool<{ id: string; mountName: string; mode: string; hostPath: string }>(
        "space.folders.add",
        { hostPath: shared, mountName: "docs", mode: "ro" },
        spaceId,
      );
      expect(added.status).toBe(200);
      expect(added.body).toMatchObject({ mountName: "docs", mode: "ro" });
      roId = added.body.id;
      await waitFor(async () => (await runningStatus()) === "running", 20_000, "the space to restart");
      const list = await owner.tool<{ entries: { name: string }[] }>(
        "files.list",
        { path: "/mnt/docs" },
        spaceId,
      );
      expect(list.body.entries.map((e) => e.name)).toEqual(["hello.txt"]);
      const read = await owner.tool<{ content: string }>(
        "files.read",
        { path: "/mnt/docs/hello.txt" },
        spaceId,
      );
      expect(read.body.content).toBe("hello from the host");
    });

    it("went through the guest agent: the VM-side mapper serves /mnt and enforces read-only", async () => {
      // files.write goes to the share through the agent as the person's Linux user; read-only refuses it.
      const write = await owner.tool<ToolBody>(
        "files.write",
        { path: "/mnt/docs/new.txt", content: "x" },
        spaceId,
      );
      expect(write.status).toBe(403);
      expect(existsSync(join(shared, "new.txt"))).toBe(false);
    });

    it("shares a read-write folder that the space can change", async () => {
      const added = await owner.tool<{ id: string }>(
        "space.folders.add",
        { hostPath: writable, mountName: "scratch", mode: "rw" },
        spaceId,
      );
      expect(added.status).toBe(200);
      rwId = added.body.id;
      await waitFor(async () => (await runningStatus()) === "running", 20_000, "the space to restart");
      const write = await owner.tool<ToolBody>(
        "files.write",
        { path: "/mnt/scratch/made.txt", content: "from the space" },
        spaceId,
      );
      expect(write.status).toBe(200);
      expect(readFileSync(join(writable, "made.txt"), "utf8")).toBe("from the space");
    });

    it("asks before sharing a risky folder, and refuses folders it must never share", async () => {
      // TurnPanel's data folder can be shared, but only once an organization admin confirms the risk.
      const data = await owner.tool<ToolBody>(
        "space.folders.add",
        { hostPath: owner.dataDir, mode: "ro" },
        spaceId,
      );
      expect(data.status).toBe(409);
      expect(data.body.code).toBe("conflict");
      expect((data.body.details as { reason?: string } | undefined)?.reason).toBe("risk_unacknowledged");
      expect(data.body.message).toContain("anyway");
      const root = await owner.tool<ToolBody>("space.folders.add", { hostPath: "/", mode: "ro" }, spaceId);
      expect(root.status).toBe(403);
      const missing = await owner.tool<ToolBody>(
        "space.folders.add",
        { hostPath: join(shared, "nope") },
        spaceId,
      );
      expect(missing.status).toBe(404);
    });

    it("lets only a space admin share folders, and viewers can still list them", async () => {
      const refused = await asPriya("space.folders.add", { hostPath: shared, mountName: "other" }, spaceId);
      expect(refused.status).toBe(403);
      const listed = await asPriya("space.folders.list", {}, spaceId);
      expect(listed.status).toBe(200);
      expect((listed.body.items as unknown[]).length).toBe(2);
    });

    it("lists host sub-folders for the picker to an organization admin only, with the data folder marked risky", async () => {
      const listed = await owner.tool<{ path: string; entries: { name: string }[]; shareable: boolean }>(
        "host.folders.list",
        { path: shared },
      );
      expect(listed.status).toBe(200);
      expect(listed.body.shareable).toBe(true);
      expect(Array.isArray(listed.body.entries)).toBe(true);
      // The data folder is listed and opened like any other, with what sharing it would expose.
      const data = await owner.tool<ToolBody>("host.folders.list", { path: owner.dataDir });
      expect(data.status).toBe(200);
      expect(data.body.risk).toEqual(expect.any(String));
      expect((await asPriya("host.folders.list", {})).status).toBe(403);
    });

    it("stops sharing a folder, restarts, and records both changes in the audit log", async () => {
      expect((await owner.tool("space.folders.remove", { folderId: roId }, spaceId)).status).toBe(200);
      await waitFor(async () => (await runningStatus()) === "running", 20_000, "the space to restart");
      const gone = await owner.tool<ToolBody>("files.list", { path: "/mnt/docs" }, spaceId);
      expect(gone.status).toBeGreaterThanOrEqual(400);
      expect((await owner.tool("space.folders.remove", { folderId: rwId }, spaceId)).status).toBe(200);
      await waitFor(async () => (await runningStatus()) === "running", 20_000, "the space to restart");
      const shared_ = await owner.tool<{ items: { details: { mountName: string } }[] }>("audit.query", {
        action: "space.folder_shared",
      });
      expect(shared_.body.items.map((e) => e.details.mountName).sort()).toEqual(["docs", "scratch"]);
      const unshared = await owner.tool<{ items: unknown[] }>("audit.query", {
        action: "space.folder_unshared",
      });
      expect(unshared.body.items).toHaveLength(2);
    });

    it("keeps shares across a restart of the space", async () => {
      await owner.tool("space.folders.add", { hostPath: shared, mountName: "docs", mode: "ro" }, spaceId);
      await waitFor(async () => (await runningStatus()) === "running", 20_000);
      await owner.tool("space.restart", {}, spaceId);
      await waitFor(async () => (await runningStatus()) === "running", 20_000);
      const read = await owner.tool<{ content: string }>(
        "files.read",
        { path: "/mnt/docs/hello.txt" },
        spaceId,
      );
      expect(read.body.content).toBe("hello from the host");
      const [folder] = (await owner.tool<{ items: { id: string }[] }>("space.folders.list", {}, spaceId)).body
        .items;
      await owner.tool("space.folders.remove", { folderId: folder?.id }, spaceId);
      await waitFor(async () => (await runningStatus()) === "running", 20_000);
    });
  });

  // Terminals run a shell in a pty, which a Windows host does not have yet ("terminals are not available on Windows yet").
  describe.skipIf(process.platform === "win32")("terminal", () => {
    interface Frame {
      op: string;
      sub: string;
      event?: { type: string; data?: string; code?: number | null };
      code?: string;
    }
    const connect = (cookie: string) =>
      new Promise<{ ws: WebSocket; frames: Frame[] }>((resolve, reject) => {
        const ws = new WebSocket(`${owner.server.url.replace("http", "ws")}/api/v1/stream`, {
          headers: { cookie, origin: owner.server.url },
        });
        const frames: Frame[] = [];
        ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
        ws.on("open", () => resolve({ ws, frames }));
        ws.on("error", reject);
      });
    const text = (frames: Frame[], sub: string) =>
      frames
        .filter((f) => f.sub === sub && f.event?.type === "output")
        .map((f) => Buffer.from(f.event?.data ?? "", "base64").toString("utf8"))
        .join("");

    it("echoes what the person types, through the real guest agent, as their own user", async () => {
      const opened = await owner.tool<{ terminalId: string; topic: string }>(
        "terminal.open",
        { cols: 80, rows: 24 },
        spaceId,
      );
      expect(opened.status).toBe(200);
      expect(opened.body.topic).toBe(`terminal:${spaceId}:${opened.body.terminalId}`);
      const { ws, frames } = await connect(owner.cookie());
      ws.send(JSON.stringify({ op: "sub", id: "t1", topic: opened.body.topic }));
      await settle();
      ws.send(JSON.stringify({ op: "input", sub: "t1", input: { data: "echo echo-$((6*7))-done\n" } }));
      await waitFor(() => text(frames, "t1").includes("echo-42-done"), 15_000, "the terminal to echo");
      // It starts in the person's own home (in a VM that is also their Linux user; host mode has one OS user).
      ws.send(JSON.stringify({ op: "input", sub: "t1", input: { data: "echo at-$(basename $HOME)-end\n" } }));
      await waitFor(() => /at-m-[a-z0-9]+-end/.test(text(frames, "t1")), 15_000, "the person's home");
      ws.send(JSON.stringify({ op: "input", sub: "t1", input: { resize: { cols: 120, rows: 40 } } }));
      ws.send(JSON.stringify({ op: "input", sub: "t1", input: { data: "exit\n" } }));
      await waitFor(() => frames.some((f) => f.event?.type === "exit"), 15_000, "the terminal to end");
      ws.close();
    });

    it("shows a reconnecting page what was on the screen", async () => {
      const opened = await owner.tool<{ terminalId: string; topic: string }>("terminal.open", {}, spaceId);
      const first = await connect(owner.cookie());
      first.ws.send(JSON.stringify({ op: "sub", id: "a", topic: opened.body.topic }));
      await settle();
      first.ws.send(JSON.stringify({ op: "input", sub: "a", input: { data: "echo remembered-line\n" } }));
      await waitFor(() => text(first.frames, "a").includes("remembered-line"), 15_000);
      first.ws.close();
      const again = await connect(owner.cookie());
      again.ws.send(JSON.stringify({ op: "sub", id: "b", topic: opened.body.topic }));
      // The scrollback is the replay sent on subscribing, not live output: the line was printed before this
      // connection existed. (Reading live output instead passed only while the shell happened to still be printing.)
      const replayed = () =>
        again.frames
          .filter((f) => f.sub === "b" && f.event?.type === "replay")
          .map((f) => Buffer.from(f.event?.data ?? "", "base64").toString("utf8"))
          .join("");
      await waitFor(() => replayed().includes("remembered-line"), 15_000, "the scrollback");
      again.ws.close();
      await owner.tool("terminal.close", { terminalId: opened.body.terminalId }, spaceId);
    });

    it("refuses viewers, and anyone else's terminal", async () => {
      const viewer = await asPriya("terminal.open", {}, spaceId);
      expect(viewer.status).toBe(403);
      const mine = await owner.tool<{ topic: string; terminalId: string }>("terminal.open", {}, spaceId);
      const { ws, frames } = await connect(priyaCookie);
      ws.send(JSON.stringify({ op: "sub", id: "x", topic: mine.body.topic }));
      await waitFor(() => frames.some((f) => f.op === "error"), 5000, "a refusal");
      expect(frames.find((f) => f.op === "error")?.code).toBe("forbidden");
      ws.close();
      await owner.tool("terminal.close", { terminalId: mine.body.terminalId }, spaceId);
    });
  });

  describe("space settings", () => {
    it("reads and changes the description, models, idle timeout and concurrent job limit", async () => {
      const before = await owner.tool<ToolBody>("space.settings.get", {}, spaceId);
      expect(before.body).toMatchObject({
        description: null,
        idleTimeoutMinutes: 10,
        concurrentJobLimit: 0,
        maxSubagents: 0,
        subagentHarnesses: null,
        browserCdp: false,
        browserMaxTabs: 20,
      });
      const set = await owner.tool<ToolBody>(
        "space.settings.set",
        {
          description: "Where field notes live",
          defaultHarnessModel: { harness: "pi", model: "provider/chat-model" },
          subagentHarnesses: [{ harness: "pi", models: ["provider/chat-model"] }],
          fallbackModel: "provider/fallback",
          backgroundModel: "provider/background",
          idleTimeoutMinutes: 30,
          concurrentJobLimit: 2,
          maxSubagents: 4,
          browserCdp: true,
          browserMaxTabs: 8,
        },
        spaceId,
      );
      expect(set.body).toMatchObject({
        description: "Where field notes live",
        defaultHarnessModel: { harness: "pi", model: "provider/chat-model" },
        subagentHarnesses: [{ harness: "pi", models: ["provider/chat-model"] }],
        fallbackModel: "provider/fallback",
        backgroundModel: "provider/background",
        idleTimeoutMinutes: 30,
        concurrentJobLimit: 2,
        maxSubagents: 4,
        browserCdp: true,
        browserMaxTabs: 8,
      });
      const cleared = await owner.tool<ToolBody>(
        "space.settings.set",
        {
          fallbackModel: null,
          concurrentJobLimit: 0,
          maxSubagents: 0,
          defaultHarnessModel: null,
          subagentHarnesses: null,
        },
        spaceId,
      );
      expect(cleared.body).toMatchObject({
        fallbackModel: null,
        concurrentJobLimit: 0,
        maxSubagents: 0,
        defaultHarnessModel: null,
        subagentHarnesses: null,
      });
    });

    it("preserves legacy background configuration and persists an explicit Off choice", async () => {
      const disconnected = await owner.tool<ToolBody>(
        "space.settings.set",
        { backgroundAgent: { harness: "codex", model: null } },
        spaceId,
      );
      expect(disconnected.status).toBe(400);
      await owner.tool("space.settings.set", { backgroundAgent: null }, spaceId);
      const result = await owner.tool<ToolBody>("space.settings.get", {}, spaceId);
      expect(result.body).toMatchObject({ backgroundAgent: null, backgroundModel: "provider/background" });
    });

    it("lets members read settings but only admins change them", async () => {
      expect((await asPriya("space.settings.get", {}, spaceId)).status).toBe(200);
      expect((await asPriya("space.settings.set", { description: "mine now" }, spaceId)).status).toBe(403);
    });

    it("says how long the VM has been up in spaces.get", async () => {
      const space = await owner.tool<{ uptimeSeconds: number | null; latestImageVersion: string | null }>(
        "spaces.get",
        {},
        spaceId,
      );
      expect(space.body.uptimeSeconds).toBeGreaterThanOrEqual(0);
    });

    it("lets admins choose which spaces may use hosted models", async () => {
      expect((await owner.tool<{ allowedSpaces: string }>("models.hostedAccessGet")).body.allowedSpaces).toBe(
        "all",
      );
      const set = await owner.tool<{ allowedSpaces: string[] }>("models.hostedAccessSet", {
        allowedSpaces: [spaceId],
      });
      expect(set.body.allowedSpaces).toEqual([spaceId]);
      expect((await asPriya("models.hostedAccessGet")).status).toBe(403);
      await owner.tool("models.hostedAccessSet", { allowedSpaces: "all" });
    });
  });

  describe("jobs", () => {
    let jobId = "";
    it("compacts a running job's context and switches its model", async () => {
      const started = await owner.tool<{ id: string }>("jobs.start", { message: { text: "hello" } }, spaceId);
      expect(started.status).toBe(200);
      jobId = started.body.id;
      await waitFor(() => harness.sessions.length > 0, 5000, "the harness to start");
      harness.last.reply("hi");
      await waitFor(
        async () =>
          (await owner.tool<{ job: { status: string } }>("jobs.get", { jobId }, spaceId)).body.job.status ===
          "idle",
        5000,
        "the turn to end",
      );

      expect((await owner.tool("jobs.compact", { jobId }, spaceId)).status).toBe(200);
      expect(harness.last.compacted).toBe(1);

      const changed = await owner.tool<{ model: string }>(
        "jobs.setModel",
        { jobId, model: "local/qwen3-8b" },
        spaceId,
      );
      expect(changed.body.model).toBe("local/qwen3-8b");
      expect(harness.last.models).toEqual(["local/qwen3-8b"]);
      const got = await owner.tool<{
        job: { model: string };
        events: { kind: string; data: { to?: string } }[];
      }>("jobs.get", { jobId }, spaceId);
      expect(got.body.job.model).toBe("local/qwen3-8b");
      expect(got.body.events.find((e) => e.kind === "job.model")?.data.to).toBe("local/qwen3-8b");
    });

    it("refuses to compact a harness that can't, and lets viewers do neither", async () => {
      expect((await asPriya("jobs.compact", { jobId }, spaceId)).status).toBe(403);
      expect((await asPriya("jobs.setModel", { jobId, model: "x" }, spaceId)).status).toBe(403);
    });

    it("runs configured background work through the signed-in harness and retains its chat log", async () => {
      const member = (await owner.tool<{ person: { id: string } }>("people.me")).body.person;
      const { cluster, nodeId } = owner.server;
      const accounts = new HarnessAccounts(
        cluster,
        loadOrCreateWorkspaceDataKey(cluster, nodeId, nodeSecretKey),
      );
      accounts.saveSignIn({
        personId: member.id,
        harness: "codex",
        credential: Buffer.from('{"tokens":{"access_token":"fictional-test-credential"}}'),
      });
      owner.server.spaces
        .get(spaceId)
        .db.run(
          "insert into harness_installs (harness, version, installed_at) values ('codex', '1.0.0', ?)",
          [new Date().toISOString()],
        );
      const configured = await owner.tool<ToolBody>(
        "space.settings.set",
        { backgroundAgent: { harness: "codex", model: "gpt-example" } },
        spaceId,
      );
      expect(configured.body).toMatchObject({ backgroundAgent: { harness: "codex", personId: member.id } });

      const previous = harness.sessions.length;
      const started = await owner.tool<{ id: string }>(
        "jobs.start",
        { harness: "pi", message: { text: "Always record the release checklist." } },
        spaceId,
      );
      expect(started.status).toBe(200);
      await waitFor(() => harness.sessions.length > previous && harness.last.sent.length > 0);
      const evidence = "The verified release checklist includes collecting merged changes.";
      harness.last.reply(evidence);
      await waitFor(() =>
        backgroundHarness.sessions.some((session) =>
          session.sent.some(({ message }) => message.text.includes("durable facts")),
        ),
      );
      const maintenance = backgroundHarness.sessions.find((session) =>
        session.sent.some(({ message }) => message.text.includes("durable facts")),
      );
      expect(maintenance?.launch).toMatchObject({
        backgroundCompletion: true,
        model: "gpt-example",
        permissionMode: "untrusted",
        mcp: { url: "", token: "" },
      });
      maintenance?.emit({
        kind: "usage",
        data: {
          source: "harness",
          inputTokens: 100,
          cachedInputTokens: 12,
          outputTokens: 24,
        },
      });
      maintenance?.reply('{"memories":[]}');
      await waitFor(async () => {
        const result = await owner.tool<{
          items: {
            jobId: string;
            prompt: string;
            reply: string;
            inputTokens: number;
            outputTokens: number;
          }[];
        }>("memory.maintenance.history", {}, spaceId);
        return result.body.items.some(
          (run) =>
            run.jobId === started.body.id &&
            run.prompt.includes(evidence) &&
            run.reply === '{"memories":[]}' &&
            run.inputTokens === 112 &&
            run.outputTokens === 24,
        );
      });
      expect(
        backgroundHarness.sessions.some((session) =>
          session.sent.some(({ message }) => message.text.includes("User request:")),
        ),
      ).toBe(false);
      await owner.tool("space.settings.set", { backgroundAgent: null }, spaceId);
    });

    it("gives background Pi access only to the selected chat model until its turn ends", async () => {
      const selected = "fixture/background";
      const previous = harness.sessions.length;
      const settings = await owner.tool(
        "space.settings.set",
        { backgroundAgent: { harness: "pi", model: selected } },
        spaceId,
      );
      expect(settings.status).toBe(200);
      const started = await owner.tool(
        "jobs.start",
        {
          harness: "pi",
          message: { text: "Correction: the venue uses the west entrance for check-in." },
        },
        spaceId,
      );
      expect(started.status).toBe(200);
      await waitFor(() => harness.sessions.length > previous && harness.last.sent.length > 0);
      harness.last.reply("The written check-in procedure uses the west entrance.");
      const sessions = () => harness.sessions.slice(previous).filter((s) => s.launch.backgroundCompletion);
      const curator = () =>
        sessions().find((s) => s.sent.some(({ message }) => message.text.includes("durable facts")));
      await waitFor(() => Boolean(curator()));
      const launch = curator()?.launch;
      expect(launch?.model).toBe(selected);
      expect(launch?.mcp.token).toBe("");
      const token = launch?.env.TURNPANEL_TOKEN;
      expect(token).toBeTruthy();
      const request = (path: string, model?: string) =>
        fetch(owner.server.url + path, {
          method: model ? "POST" : "GET",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          ...(model ? { body: JSON.stringify({ model, messages: [] }) } : {}),
        });
      expect((await request("/api/v1/tools")).status).toBe(401);
      expect((await request("/v1/chat/completions", "fixture/other")).status).toBe(403);
      expect((await request("/v1/responses", selected)).status).toBe(403);
      expect((await request("/v1/chat/completions", selected)).status).toBe(404);
      for (const session of sessions())
        session.reply(session === curator() ? '{"memories":[]}' : "Record the venue check-in procedure");
      await waitFor(() => curator()?.closed === true);
      expect((await request("/v1/chat/completions", selected)).status).toBe(401);
      await owner.tool("space.settings.set", { backgroundAgent: null }, spaceId);
    });

    it("reads a stored tool output a range at a time", async () => {
      const ctx = owner.server.spaces.get(spaceId);
      const dir = join(owner.dataDir, "spaces", spaceId, "blobs");
      mkdirSync(dir, { recursive: true });
      const body = "line one\nline two\nline three\n".repeat(100);
      writeFileSync(join(dir, "blb_test"), body);
      ctx.db.run("insert into job_blobs (id, job_id, bytes, path) values (?, ?, ?, ?)", [
        "blb_test",
        jobId,
        body.length,
        "blobs/blb_test",
      ]);
      const first = await owner.tool<{ text: string; totalBytes: number; more: boolean }>(
        "blobs.get",
        { jobId, blobId: "blb_test", limit: 20 },
        spaceId,
      );
      expect(first.body).toMatchObject({ text: body.slice(0, 20), totalBytes: body.length, more: true });
      const rest = await owner.tool<{ text: string; more: boolean }>(
        "blobs.get",
        { jobId, blobId: "blb_test", offset: 20, limit: 100_000 },
        spaceId,
      );
      expect(rest.body.text).toBe(body.slice(20));
      expect(rest.body.more).toBe(false);
      const other = await owner.tool<ToolBody>(
        "blobs.get",
        { jobId: "job_other", blobId: "blb_test" },
        spaceId,
      );
      expect(other.status).toBe(404);
    });
  });

  describe("the agent browser", () => {
    it("is wired to the space's guest agent: a host-mode agent says it has no browser, in words", async () => {
      const jobs = await owner.tool<{ items: { id: string }[] }>("jobs.list", {}, spaceId);
      const jobId = jobs.body.items[0]?.id as string;
      const owned = (await owner.tool<{ person: { id: string } }>("people.me")).body.person.id;
      await expect(
        owner.server.registry.call({
          principal: jobToken(owned, spaceId, jobId),
          tool: "browser.open",
          space: spaceId,
          input: { url: "https://example.org" },
        }),
      ).rejects.toMatchObject({ message: expect.stringMatching(/browser/i) });
    });
  });

  describe("linking spaces", () => {
    it("requires a source admin and deduplicates requests", async () => {
      const computer = owner.server.superSpaceId;
      const refused = await asPriya("integrations.linkSpace", { spaceId: computer }, spaceId);
      expect(refused.body.code).toBe("forbidden");
      const link = await owner.tool<{ id: string; policy: null }>(
        "integrations.linkSpace",
        { spaceId: computer },
        spaceId,
      );
      expect(link.status).toBe(200);
      expect(link.body.policy).toBeNull();
      const again = await owner.tool<ToolBody>("integrations.linkSpace", { spaceId: computer }, spaceId);
      expect(again.body.code).toBe("conflict");
      const removed = await owner.tool(
        "integrations.setSpaceGrant",
        { id: link.body.id, policy: null },
        spaceId,
      );
      expect(removed.status).toBe(200);
    });
  });

  it("runs a Director check through the guest after approval in the Director conversation", async () => {
    const command = "printf 'checked-%s' 42";
    expect((await asPriya("terminal.run", { command }, spaceId)).status).toBe(403);
    const enabled = await owner.tool<{ jobId: string; spaceId: string }>("director.enable", {});
    const { jobId, spaceId: home } = enabled.body;
    const session = () => harness.sessions.find((s) => s.launch.jobId === jobId);
    await waitFor(() => Boolean(session()));
    const launch = session()?.launch;
    const base = launch?.mcp.url.replace(/\/mcp\?tools=core$/, "");
    const run = fetch(`${base}/api/v1/spaces/${spaceId}/tools/terminal.run`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${launch?.mcp.token}` },
      body: JSON.stringify({ command }),
    });
    let requestId: string | undefined;
    await waitFor(
      async () => {
        const job = await owner.tool<{
          events: { kind: string; data: { server?: string; elicitationId?: string } }[];
        }>("jobs.get", { jobId }, home);
        requestId = job.body.events.find(
          (e) => e.kind === "elicitation.requested" && e.data.server === "terminal",
        )?.data.elicitationId;
        return Boolean(requestId);
      },
      5000,
      "Director terminal approval",
    );
    const approved = await owner.tool(
      "jobs.respond",
      { jobId, requestId, action: "accept", content: { allow: true } },
      home,
    );
    expect(approved.status).toBe(200);
    const result = await run;
    expect(await result.json()).toMatchObject({
      output: expect.stringContaining("checked-42"),
      exitCode: 0,
      timedOut: false,
    });
    session()?.reply("Checked.");
    await owner.tool("director.disable", {});
  });

  describe("deleting a space", () => {
    it("asks for a confirmation token first, then destroys the VM and removes the data", async () => {
      const made = await owner.tool<{ id: string }>("spaces.create", { name: "Doomed" });
      const id = made.body.id;
      await waitFor(
        async () => (await owner.tool<{ status: string }>("spaces.get", {}, id)).body.status === "running",
        20_000,
      );
      const dir = join(owner.dataDir, "spaces", id);
      expect(existsSync(dir)).toBe(true);

      const first = await owner.tool<{ deleted: boolean; confirmationToken: string; willDelete: string }>(
        "spaces.delete",
        {},
        id,
      );
      expect(first.body.deleted).toBe(false);
      expect(first.body.willDelete).toContain("Nothing can be recovered");
      expect(existsSync(dir)).toBe(true);

      const wrong = await owner.tool<ToolBody>("spaces.delete", { confirmationToken: "1.nonsense" }, id);
      expect(wrong.status).toBe(403);
      // A token is for one space only.
      const other = await owner.tool<ToolBody>(
        "spaces.delete",
        { confirmationToken: first.body.confirmationToken },
        spaceId,
      );
      expect(other.status).toBe(403);
      expect(existsSync(dir)).toBe(true);

      const done = await owner.tool<{ deleted: boolean }>(
        "spaces.delete",
        { confirmationToken: first.body.confirmationToken },
        id,
      );
      expect(done.body.deleted).toBe(true);
      expect(existsSync(dir)).toBe(false);
      const replay = await owner.tool<{ deleted: boolean }>(
        "spaces.delete",
        { confirmationToken: first.body.confirmationToken },
        id,
      );
      expect(replay.body.deleted).toBe(true);
      expect(
        (await asPriya("spaces.delete", { confirmationToken: first.body.confirmationToken }, id)).status,
      ).toBe(404);
      const listed = await owner.tool<{ items: { id: string }[] }>("spaces.list", { includeArchived: true });
      expect(listed.body.items.map((s) => s.id)).not.toContain(id);
      const events = await owner.tool<{ items: { target?: { id?: string } }[] }>("audit.query", {
        action: "space.deleted",
      });
      expect(events.body.items.some((e) => e.target?.id === id)).toBe(true);
    });

    it("removes a space whose runtime was already removed without provisioning it", async () => {
      const made = await owner.tool<{ id: string }>("spaces.create", { name: "Missing sandbox" });
      const id = made.body.id;
      await waitFor(async () => runtime.status(id) === "running", 20_000);
      await runtime.destroy(id, { keepData: false });
      const ensure = vi.spyOn(runtime, "ensure");
      try {
        const first = await owner.tool<{ confirmationToken: string }>("spaces.delete", {}, id);
        const done = await owner.tool<{ deleted: boolean; cleanup?: unknown }>(
          "spaces.delete",
          { confirmationToken: first.body.confirmationToken },
          id,
        );
        expect(done.body.deleted).toBe(true);
        expect(done.body.cleanup).toBeUndefined();
        expect(ensure).not.toHaveBeenCalled();
        expect((await owner.tool("spaces.get", {}, id)).status).toBe(404);
      } finally {
        ensure.mockRestore();
      }
    });

    it("issues a clean-up receipt that only the deleting person can use", async () => {
      const made = await owner.tool<{ id: string }>("spaces.create", { name: "Leftover terminals" });
      const id = made.body.id;
      await waitFor(async () => runtime.status(id) === "running", 20_000);
      const close = vi.spyOn(TerminalService.prototype, "closeSpace").mockImplementationOnce(() => {
        throw new Error("internal terminal detail");
      });
      try {
        const first = await owner.tool<{ confirmationToken: string }>("spaces.delete", {}, id);
        const done = await owner.tool<{
          deleted: boolean;
          cleanup: { nodeId: string; sandbox: string; token: string; warnings: string[] };
        }>("spaces.delete", { confirmationToken: first.body.confirmationToken }, id);
        expect(done.body.deleted).toBe(true);
        const { warnings, ...receipt } = done.body.cleanup;
        expect(warnings[0]).toContain("Couldn't close the space's terminals.");
        expect(warnings[0]).not.toContain("internal terminal detail");
        expect((await owner.tool("spaces.get", {}, id)).status).toBe(404);
        const callsBeforeRetry = close.mock.calls.length;
        expect((await asPriya("spaces.retryCleanup", { ...receipt, spaceId: id })).status).toBe(403);
        expect(close).toHaveBeenCalledTimes(callsBeforeRetry);
        expect((await owner.tool("spaces.retryCleanup", { ...receipt, spaceId: id })).body).toEqual({
          warnings: [],
        });
        expect(close).toHaveBeenCalledTimes(callsBeforeRetry + 1);
        expect(close).toHaveBeenLastCalledWith(id);
      } finally {
        close.mockRestore();
      }
    });

    it("lets only a space admin delete", async () => {
      expect((await asPriya("spaces.delete", {}, spaceId)).status).toBe(403);
    });
  });
});
