import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { newId } from "@turnpanel/api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { FAKE_CAPABILITIES, FakeHarness } from "./testing/fake-harness.js";
import { type OwnerServer, startOwnerServer, waitFor } from "./testing/owner-server.js";
import { FakeSocket } from "./voice/fakes.js";

/**
 * Director (director.md): an organization admin's personal agent, in a Director space on the host that only its
 * person reaches. Runs on any machine: the space has no VM.
 */

vi.setConfig({ testTimeout: 30_000 });

const live = new FakeSocket("test");
const preview = new FakeSocket("preview");
const harness = new FakeHarness("pi");
let owner: OwnerServer;

interface ToolBody {
  code?: string;
  message?: string;
  [key: string]: unknown;
}

const signedIn = async (email: string, password: string) => {
  const res = await owner.api("/api/auth/sign-in/email", { email, password });
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
};

const as =
  (cookie: string) =>
  async (name: string, input: unknown = {}, space?: string) => {
    const res = await fetch(
      `${owner.server.url}${space ? `/api/v1/spaces/${space}/tools/${name}` : `/api/v1/tools/${name}`}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", origin: owner.server.url, cookie },
        body: JSON.stringify(input),
      },
    );
    return { status: res.status, body: (await res.json()) as ToolBody };
  };

const join_ = async (email: string, name: string, role: "member" | "admin", password: string) => {
  const invite = await owner.tool<{ link: string }>("people.invite", { email, role });
  const token =
    new URL(invite.body.link, "http://x").searchParams.get("token") ?? invite.body.link.split("/").pop();
  await owner.api("/api/v1/invitations/accept", { token, name, password });
  const cookie = await signedIn(email, password);
  const me = await as(cookie)("people.me");
  return { id: (me.body.person as { id: string }).id, cookie };
};

let priya: { id: string; cookie: string };
let noor: { id: string; cookie: string };

describe("Director", () => {
  beforeAll(async () => {
    owner = await startOwnerServer({
      server: {
        adapters: () => new Map([["pi", harness]]),
        voice: {
          socket: () => {
            const socket = live.sent.length ? preview : live;
            queueMicrotask(() => {
              socket.emit("open");
              socket.serve({ setupComplete: {} });
              if (socket === preview) {
                socket.serve({
                  serverContent: {
                    modelTurn: {
                      parts: [{ inlineData: { data: "AQACAA==", mimeType: "audio/pcm;rate=24000" } }],
                    },
                    turnComplete: true,
                  },
                });
              }
            });
            return socket;
          },
        },
      },
    });
    priya = await join_("priya@example.org", "Priya Shah", "member", "marigold-harbour-77-lamp");
    noor = await join_("noor@example.org", "Noor Haddad", "admin", "copper-meadow-42-violin");
  }, 60_000);

  afterAll(async () => {
    await owner?.server.stop();
  });

  it("is off until the admin turns it on", async () => {
    const res = await owner.tool<ToolBody>("director.get", {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: true, enabled: false, state: "off", harness: "pi" });
  });

  it("isn't available to an organization member", async () => {
    const got = await as(priya.cookie)("director.get");
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ available: false, unavailableReason: "not_admin" });
    const on = await as(priya.cookie)("director.enable");
    expect(on.status).toBe(503);
  });

  let spaceId = "";
  let jobId = "";

  it("turned on, makes a Director space on the host and a Director job owned by its person", async () => {
    const res = await owner.tool<ToolBody>("director.enable", {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: true, enabled: true });
    spaceId = res.body.spaceId as string;
    jobId = res.body.jobId as string;
    expect(spaceId).toMatch(/^spc_/);
    expect(jobId).toMatch(/^job_/);

    const got = await owner.tool<ToolBody>("director.get", {});
    expect(got.body).toMatchObject({ enabled: true, spaceId, jobId });
    await waitFor(async () => {
      const job = await owner.tool<{ job: { ownerId: string; title: string } }>(
        "jobs.get",
        { jobId },
        spaceId,
      );
      return job.status === 200 && job.body.job?.title === "Director";
    });

    // Its harness reaches TurnPanel at the organization endpoint, as its person in every space (director.md §3).
    await waitFor(() => harness.sessions.some((s) => s.launch.jobId === jobId));
    const launch = harness.sessions.find((s) => s.launch.jobId === jobId)?.launch;
    expect(launch?.mcp.url).toMatch(/\/mcp\?tools=core$/);
    const guidance = launch?.guidance?.join("\n");
    expect(guidance).toContain("terminal_run");
    expect(guidance).toContain("director_routing_set");
    expect(guidance).toMatch(
      /offer_install.*Wait for the person's reply.*On acceptance call harnesses_ensure.*sign_in_required.*On decline/,
    );
    expect(guidance).toContain("director_overview");
    expect(guidance).toContain("/work/Director/Plan.md");
    expect(guidance).toContain("notify_send");
    expect(guidance).toContain("Delegate execution to TurnPanel jobs");
    expect(guidance).toMatch(/director_work.*spaces_list.*memory_search.*spaces_create/);
    expect(guidance).toMatch(/jobs_send.*jobs_subAgentOptions.*jobs_start/);
    expect(guidance).toContain("memory_save");
    expect(guidance).toContain("turnpanel-director");
    expect(guidance).not.toContain("Use a built-in sub-agent tool");
    expect(guidance).not.toContain("call jobs_setTitle");
    expect(guidance).toContain("one or two short sentences");
    expect(guidance).not.toContain("generative UI first");
    const me = await fetch(`${launch?.mcp.url.replace(/\/mcp\?tools=core$/, "")}/api/v1/tools/people.me`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${launch?.mcp.token}` },
      body: "{}",
    });
    const caller = ((await me.json()) as { caller?: string }).caller;
    expect(caller).toBe("director");

    // Turning it on again makes nothing new.
    const again = await owner.tool<ToolBody>("director.enable", {});
    expect(again.body).toMatchObject({ spaceId, jobId });
  });

  it("is its person's alone: another admin can't reach its space", async () => {
    const res = await as(noor.cookie)("jobs.get", { jobId }, spaceId);
    expect(res.status).toBe(404);
    const list = await as(noor.cookie)("spaces.list");
    expect(JSON.stringify(list.body)).not.toContain(spaceId);
  });

  it("routes Gemini Live requests to the current Director and speaks its answer", async () => {
    const view = () => owner.tool<ToolBody>("voice.settings.get", { spaceId });
    expect((await view()).body.effective).toMatchObject({ agent: { available: false, missingKey: true } });
    const sample = () => owner.tool<ToolBody>("voice.preview", { geminiVoice: "Kore" }, spaceId);
    expect((await sample()).status).toBe(503);
    const saved = await owner.tool(
      "secrets.set",
      {
        name: "voice.gemini",
        owner: "person",
        value: "fictional-gemini-key",
        binding: { mode: "broker" },
      },
      spaceId,
    );
    expect(saved.status).toBe(200);
    expect((await view()).body.effective).toMatchObject({ agent: { available: true } });
    const started = await owner.tool<ToolBody>("voice.start", { mode: "agent", jobId }, spaceId);
    expect(started.status).toBe(200);
    expect((await sample()).body).toEqual({ pcm: "AQACAA==" });
    expect(preview.sent[0]?.setup).toMatchObject({
      generationConfig: { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } } },
    });
    expect(preview.sent[0]?.setup).not.toHaveProperty("tools");
    expect(preview.sent[1]).toMatchObject({ realtimeInput: { text: expect.stringContaining("Hi there") } });
    expect(preview.closed).toBe(true);
    expect(live.closed).toBe(false);
    expect((await view()).body.settings).toMatchObject({ geminiVoice: "Puck" });
    const session = harness.sessions.find((s) => s.launch.jobId === jobId);
    if (!session) throw new Error("Director has no harness");
    if (session.sent.length) {
      session.reply("Ready.");
      await waitFor(async () => (await owner.tool<ToolBody>("director.get", {})).body.state === "idle");
    }
    const text = "What is waiting for me?";
    live.serve({ serverContent: { inputTranscription: { text } } });
    live.serve({ toolCall: { functionCalls: [{ id: "call_1", name: "ask_agent", args: { text } }] } });
    const answering = () =>
      harness.sessions.find(
        (s) => s.launch.jobId === jobId && s.sent.some((turn) => turn.message.text === text),
      );
    await waitFor(() => !!answering());
    answering()?.emit({
      kind: "usage",
      data: {
        source: "harness",
        inputTokens: 180,
        cachedInputTokens: 40,
        outputTokens: 30,
        reasoningTokens: 10,
      },
    });
    answering()?.reply("Two reviews are waiting.");
    await waitFor(() =>
      live.sent.some((m) => JSON.stringify(m.toolResponse ?? {}).includes("Two reviews are waiting.")),
    );
    expect(JSON.stringify(live.sent)).not.toContain("fictional-gemini-key");
    await owner.tool("voice.stop", { sessionId: started.body.sessionId });
    expect(live.closed).toBe(true);
  });

  it("starts over with a new conversation and the same private memory", async () => {
    const director = await asDirector();
    const saved = await director(
      "memory.save",
      { name: "style", kind: "preference", description: "Style", body: "Put the decision first." },
      spaceId,
    );
    expect(saved.status).toBe(200);
    const res = await owner.tool<ToolBody>("director.reset", {});
    expect(res.status).toBe(200);
    expect(res.body.jobId).not.toBe(jobId);
    expect(res.body.spaceId).toBe(spaceId);
    expect(res.body.usage).toMatchObject({ totalTokens: 250 });
    const now = new Date();
    now.setUTCMinutes(0, 0, 0);
    const filtered = await owner.tool<ToolBody>("usage.query", {
      filters: { space: spaceId },
      from: new Date(now.getTime() - 3600000).toISOString(),
      to: new Date(now.getTime() + 3600000).toISOString(),
    });
    expect(filtered.body.totals).toMatchObject({ tokens: 250 });
    await waitFor(() => harness.sessions.some((s) => s.launch.jobId === res.body.jobId));
    const next = harness.sessions.find((s) => s.launch.jobId === res.body.jobId);
    expect(next?.launch.guidance?.join("\n")).toContain("Put the decision first.");
  });

  it("pauses and resumes, and changes its settings", async () => {
    const paused = await owner.tool<ToolBody>("director.pause", {});
    expect(paused.body).toMatchObject({ state: "paused", pausedReason: "person" });
    const resumed = await owner.tool<ToolBody>("director.resume", {});
    expect(resumed.body.state).not.toBe("paused");
    const set = await owner.tool<ToolBody>("director.settings.set", {
      budgetUsdMonth: 25,
      heartbeatMinutes: 30,
      answerAfterMinutes: null,
    });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ heartbeatMinutes: 30, answerAfterMinutes: null });
    expect((set.body.budget as { capUsd: number }).capUsd).toBe(25);
  });

  /** Calls a tool as the current Director job's harness would, with its own token. */
  const asDirector = async () => {
    const got = await owner.tool<ToolBody>("director.get", {});
    const current = got.body.jobId as string;
    await waitFor(() => harness.sessions.some((s) => s.launch.jobId === current));
    const launch = harness.sessions.find((s) => s.launch.jobId === current)?.launch;
    const base = launch?.mcp.url.replace(/\/mcp\?tools=core$/, "") ?? "";
    return async (name: string, input: unknown = {}, space?: string) => {
      const res = await fetch(
        `${base}${space ? `/api/v1/spaces/${space}/tools/${name}` : `/api/v1/tools/${name}`}`,
        {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${launch?.mcp.token}` },
          body: JSON.stringify(input),
        },
      );
      return { status: res.status, body: (await res.json()) as ToolBody };
    };
  };

  it("saves personal agent preferences, checks the target and restores default routing", async () => {
    const director = await asDirector();
    const initial = await director("director.routing");
    expect(initial.body).toMatchObject({ preferences: [], accounts: expect.any(Array) });
    expect(JSON.stringify(initial.body)).not.toContain("accountLabel");
    const preferences = [
      { harness: "codex", model: "example", guidance: "Review" },
      { harness: "pi", model: "local/example", guidance: "Summaries" },
    ];
    expect((await director("director.routing.set", { preferences })).body).toEqual({ preferences });
    const target = await director("director.routing", { spaceId: owner.server.superSpaceId });
    expect(target.body).toMatchObject({ preferences, availability: ["unavailable", expect.any(String)] });
    expect(
      (await director("director.routing.set", { preferences: [{ ...preferences[0], model: " " }] })).status,
    ).toBeGreaterThanOrEqual(400);
    expect((await owner.tool("director.routing", {})).body).toMatchObject({ preferences });
    expect((await director("director.routing.set", { preferences: [] })).body).toEqual({ preferences: [] });
    expect((await director("director.routing")).body).toEqual(initial.body);
  });

  it("requires the member session to delegate job decisions and exposes revocation to Director", async () => {
    const director = await asDirector();
    expect((await director("director.work")).body.delegateJobDecisions).toBe(false);
    expect((await director("director.settings.set", { delegateJobDecisions: true })).status).toBe(403);
    for (const delegateJobDecisions of [true, false]) {
      const changed = await owner.tool<ToolBody>("director.settings.set", { delegateJobDecisions });
      expect((await as(noor.cookie)("director.get")).body.delegateJobDecisions).toBe(false);
      expect(changed.body.delegateJobDecisions).toBe(delegateJobDecisions);
      expect((await director("director.work")).body.delegateJobDecisions).toBe(delegateJobDecisions);
    }
    const audit = await owner.tool<{ items: { details?: { delegateJobDecisions?: boolean } }[] }>(
      "audit.query",
      {
        action: "director.settings_changed",
      },
    );
    expect(audit.body.items.map((event) => event.details?.delegateJobDecisions)).toEqual(
      expect.arrayContaining([true, false]),
    );
  });

  it("reads the coordination guide privately and discovers the target space through the proxy", async () => {
    const current = (await owner.tool<ToolBody>("director.get", {})).body.jobId;
    const launch = harness.sessions.find((s) => s.launch.jobId === current)?.launch;
    if (!launch) throw new Error("Missing Director launch");
    const mcp = new Client({ name: "director-test", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(launch.mcp.url), {
      requestInit: { headers: { authorization: `Bearer ${launch.mcp.token}` } },
    });
    try {
      await mcp.connect(transport);
      const names = (await mcp.listTools()).tools.map((t) => t.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "skills_use",
          "jobs_subAgentOptions",
          "director_routing",
          "director_routing_set",
        ]),
      );
      expect(names).not.toContain("services_list");
      const guide = await mcp.callTool({ name: "skills_use", arguments: { skill: "turnpanel-director" } });
      expect(guide.structuredContent).toMatchObject({
        instructions: expect.stringContaining("automations.list"),
      });
      const reference = await mcp.callTool({
        name: "tools_call",
        arguments: {
          name: "files.read",
          input: { path: "/space/skills/turnpanel-director/references/systems.md" },
        },
      });
      expect(reference.structuredContent).toMatchObject({
        content: expect.stringContaining("automations.runs"),
      });
      const space = owner.server.superSpaceId;
      const schema = await mcp.callTool({
        name: "tools_describe",
        arguments: { space, name: "services.list" },
      });
      expect(schema.structuredContent).toMatchObject({ name: "services.list" });
      const result = await mcp.callTool({
        name: "tools_call",
        arguments: { space, name: "services.list", input: {} },
      });
      expect(result.isError).not.toBe(true);
    } finally {
      await mcp.close();
    }
  });

  it("projects pending service edits into Director without copying the definition", async () => {
    const director = await asDirector();
    const work = owner.server.superSpaceId;
    const created = await owner.tool<{ service: { id: string; authorization: { revision: string } } }>(
      "services.create",
      {
        definition: { name: "preview", command: "npm start", runAs: "space" },
        start: false,
      },
      work,
    );
    expect(created.status).toBe(200);
    const id = created.body.service.id;
    const status = async () => (await owner.tool<ToolBody>("director.get", {})).body;
    const proposed = await director("services.update", { id, changes: { command: "npm run preview" } }, work);
    expect(proposed.status).toBe(200);
    const proposalId = proposed.body.proposalId;
    expect(proposalId).toBeTruthy();
    expect((await status()).serviceReviews).toEqual([
      { serviceId: id, spaceId: work, spaceName: expect.any(String), proposalId },
    ]);
    const decision = { id, proposalId, approve: false };
    expect((await director("services.reviewUpdate", decision, work)).status).not.toBe(200);
    expect((await owner.tool("services.reviewUpdate", decision, work)).status).toBe(200);
    expect((await status()).serviceReviews).toBeUndefined();
    const got = await owner.tool<ToolBody>("services.get", { id, lines: 0 }, work);
    expect(got.body.service).toMatchObject({ definition: { command: "npm start" } });

    const grant = await owner.tool(
      "services.consent",
      { id, grant: true, revision: created.body.service.authorization.revision },
      work,
    );
    expect(grant.status).toBe(200);
    const next = await director("services.update", { id, changes: { command: "npm run serve" } }, work);
    expect(next.status).toBe(200);
    expect((await status()).serviceReviews).toMatchObject([
      { serviceId: id, proposalId: next.body.proposalId },
    ]);
    expect((await owner.tool("services.reviewUpdate", { ...decision, approve: true }, work)).status).toBe(
      409,
    );
    const approved = await owner.tool<ToolBody>(
      "services.reviewUpdate",
      { id, proposalId: next.body.proposalId, approve: true },
      work,
    );
    expect(approved.body.service).toMatchObject({ definition: { command: "npm run serve" } });
    expect((await status()).serviceReviews).toBeUndefined();
  });

  it("delivers private Director alerts to its owner and opens the right conversation", async () => {
    const director = await asDirector();
    const alert = {
      id: "work.ready",
      label: "Work ready",
      priority: "important",
      title: "Release notes ready",
    };
    const sent = await director("notify.send", alert);
    expect(sent.body).toEqual({ sent: 1, kind: `custom:${spaceId}:work.ready` });
    const work = owner.server.superSpaceId;
    await director("notify.send", { ...alert, title: "Project check complete" }, work);
    await director(
      "notify.send",
      { ...alert, title: "Team report ready", to: [{ type: "person", id: noor.id }] },
      work,
    );
    const inbox = await owner.tool<{ items: ToolBody[] }>("notifications.list", {});
    for (const title of [alert.title, "Project check complete"]) {
      expect(inbox.body.items).toContainEqual(
        expect.objectContaining({ title, priority: "important", link: { route: "/director" } }),
      );
    }
    const other = await as(noor.cookie)("notifications.list");
    expect(other.body.items).toContainEqual(
      expect.objectContaining({ title: "Team report ready", link: { route: `/spaces/${work}` } }),
    );
    expect(other.body.items).not.toContainEqual(expect.objectContaining({ title: alert.title }));
  });

  it("prepares an explicit agent before starting and asks once for a rollout", async () => {
    const director = await asDirector();
    const work = owner.server.superSpaceId;
    const blocked = await director(
      "jobs.start",
      { harness: "codex", message: { text: "Check the notes" } },
      work,
    );
    expect(blocked.status).toBe(409);
    expect(blocked.body.details).toMatchObject({
      preparation: { status: "host_install_required", changed: false },
    });
    const started = await director(
      "jobs.start",
      { harness: "pi", message: { text: "Review the notes" } },
      work,
    );
    expect(started.status).toBe(200);
    expect(started.body.harness).toBe("pi");
    const asked = await director("harnesses.ensure", { harness: "pi", spaces: [work, newId("space")] });
    expect(asked.body.code).toBe("confirmation_pending");
    const { requestId } = asked.body.details as { requestId: string };
    const allowed = await owner.tool<ToolBody>("director.confirm", { requestId, allow: true });
    expect(allowed.status).toBe(200);
    const single = await director("harnesses.ensure", { harness: "pi", spaces: [work] });
    expect(single.body.items).toMatchObject([{ space: work, status: "ready", changed: false }]);
  });

  it("waits for its person on a confirm-tier call, then runs it when they allow", async () => {
    const director = await asDirector();
    const work = owner.server.superSpaceId;
    const started = await director("jobs.start", { message: { text: "draft the notes" } }, work);
    expect(started.status).toBe(200);
    const draft = started.body.id as string;

    const asked = await director("jobs.delete", { jobId: draft }, work);
    expect(asked.status).toBe(409);
    expect(asked.body.code).toBe("confirmation_pending");
    const requestId = (asked.body.details as { requestId: string }).requestId;
    expect(requestId).toBeTruthy();
    // Nothing ran yet.
    expect((await owner.tool("jobs.get", { jobId: draft }, work)).status).toBe(200);

    const allowed = await owner.tool<ToolBody>("director.confirm", { requestId, allow: true });
    expect(allowed.status).toBe(200);
    await waitFor(async () => (await owner.tool("jobs.get", { jobId: draft }, work)).status === 404);
    // Its person was told it needed them.
    const inbox = await owner.tool<{ items: { kind: string }[] }>("notifications.list", {});
    expect(inbox.body.items.some((n) => n.kind === "director.needs_you")).toBe(true);
  });

  it("lets its person alone decide that one job acts without asking, once", async () => {
    const director = await asDirector();
    const work = owner.server.superSpaceId;
    const start = async (text: string) =>
      (await director("jobs.start", { message: { text } }, work)).body.id as string;
    const change = (jobId: string) =>
      director("jobs.setPermissionMode", { jobId, mode: "auto", reason: "It runs many checks." }, work);
    const mode = async (jobId: string) =>
      (await owner.tool<{ job: { permissionMode: string } }>("jobs.get", { jobId }, work)).body.job
        .permissionMode;
    // The fake's own default isn't one of Pi's modes, and Director may not change a mode TurnPanel can't place.
    const fakeMode = harness.defaultPermissionMode;
    harness.defaultPermissionMode = "approve";
    const job = await start("check every link");

    // Without the delegation nothing is asked.
    await owner.tool("director.settings.set", { delegateJobDecisions: false });
    const refused = await change(job);
    expect(refused.status).toBe(403);
    expect(refused.body.details).toMatchObject({ reason: "director_never" });

    await owner.tool("director.settings.set", { delegateJobDecisions: true });
    const options = await director("jobs.permissionOptions", { jobId: job }, work);
    expect(options.body.modes).toMatchObject([
      { id: "approve", director: "allow" },
      { id: "auto", unrestricted: true, director: "ask_once" },
    ]);
    const asked = await change(job);
    expect(asked.body.code).toBe("confirmation_pending");
    const { requestId } = asked.body.details as { requestId: string };
    expect(((await change(job)).body.details as { requestId: string }).requestId).toBe(requestId);
    expect(await mode(job)).toBe("approve");
    expect((await director("director.confirm", { requestId, allow: true })).status).toBe(403);
    expect((await as(noor.cookie)("director.confirm", { requestId, allow: true })).status).not.toBe(200);

    const allowed = await owner.tool<ToolBody>("director.confirm", { requestId, allow: true });
    expect(allowed.body.error).toBeUndefined();
    expect(await mode(job)).toBe("auto");

    const other = await start("check every image");
    harness.defaultPermissionMode = fakeMode;
    const second = (await change(other)).body.details as { requestId: string };
    await owner.tool("director.confirm", { requestId: second.requestId, allow: false });
    expect((await change(other)).status).toBe(403);
    expect(await mode(other)).toBe("approve");
    await owner.tool("director.settings.set", { delegateJobDecisions: false });
  });

  it("answers an approval in a job it started, with its reason on the record", async () => {
    const director = await asDirector();
    const work = owner.server.superSpaceId;
    const started = await director("jobs.start", { message: { text: "tidy the build folder" } }, work);
    const child = started.body.id as string;
    await waitFor(() => harness.sessions.some((s) => s.launch.jobId === child));
    const session = harness.sessions.find((s) => s.launch.jobId === child);
    session?.emit({
      kind: "approval.requested",
      data: {
        approvalId: "apr_director",
        title: "Run rm -rf build",
        detail: "in /work",
        options: [{ id: "allow", label: "Allow once", kind: "allow_once" }],
      },
    });
    await waitFor(async () => {
      const job = await owner.tool<{ job: { status: string } }>("jobs.get", { jobId: child }, work);
      return job.body.job?.status === "waiting";
    });

    const noReason = await director(
      "jobs.respond",
      { jobId: child, requestId: "apr_director", optionId: "allow" },
      work,
    );
    expect(noReason.status).toBe(400);

    const answered = await director(
      "jobs.respond",
      { jobId: child, requestId: "apr_director", optionId: "allow", reason: "It only removes build output." },
      work,
    );
    expect(answered.status).toBe(200);
    await waitFor(() => session?.answers.some((a) => a.requestId === "apr_director") ?? false);
    const read = await owner.tool<{ events: { kind: string; data: Record<string, unknown> }[] }>(
      "jobs.get",
      { jobId: child },
      work,
    );
    const resolved = read.body.events.find((e) => e.kind === "approval.resolved");
    expect(resolved?.data.director).toMatchObject({ reason: "It only removes build output." });
  });

  it("refuses quick commands with an implicit destination or on the host", async () => {
    const director = await asDirector();
    const input = { command: "pwd" };
    expect((await director("terminal.run", input)).status).toBe(400);
    expect((await director("terminal.run", input, owner.server.superSpaceId)).status).toBe(409);
  });

  it("requires a destination outside Director even when the space defaults to its own", async () => {
    const director = await asDirector();
    for (const target of [undefined, spaceId]) {
      const result = await director("jobs.start", { message: { text: "Check the release" } }, target);
      expect(result.status).toBe(400);
      expect(result.body.code).toBe("invalid_input");
    }
  });

  it("uploads, previews and downloads the same private chat attachment only for the owner", async () => {
    const director = await asDirector();
    const path = "/space/.jobs/uploads/sample/brief.txt";
    const bytes = Buffer.from("Studio brief");
    const put = async (action: string, offset: number) =>
      owner.tool(
        "files.write",
        {
          path,
          encoding: "base64",
          content: action === "chunk" ? bytes.toString("base64") : "",
          makeDirs: true,
          upload: { action, offset, size: bytes.length, id: "brief" },
        },
        spaceId,
      );
    expect((await put("chunk", 0)).status).toBe(200);
    expect((await put("finish", bytes.length)).status).toBe(200);
    expect((await director("files.read", { path }, spaceId)).body.content).toBe("Studio brief");
    for (const download of [0, 1]) {
      const url = `${owner.server.url}/api/v1/spaces/${spaceId}/files/raw?path=${encodeURIComponent(path)}&download=${download}`;
      const preview = await fetch(url, { headers: { cookie: owner.cookie() } });
      expect(preview.status).toBe(200);
      expect(await preview.text()).toBe("Studio brief");
      expect(preview.headers.get("content-disposition")).toContain(download ? "attachment" : "inline");
      expect((await fetch(url, { headers: { cookie: noor.cookie } })).status).toBe(404);
    }
  });
  it("shares the private plan with the current Director and refuses stale edits", async () => {
    const director = await asDirector();
    const path = "/work/Director/Plan.md";
    const created = await owner.tool(
      "files.write",
      { path, content: "# To do\n- [ ] Atlas", ifAbsent: true },
      spaceId,
    );
    expect(created.status).toBe(200);
    const read = await director("files.read", { path }, spaceId);
    expect(read.body.content).toContain("Atlas");
    expect(read.body.etag).toBeTruthy();
    const edit = { path, content: "# To do\n- [x] Atlas", ifMatch: read.body.etag };
    expect((await director("files.write", edit, spaceId)).status).toBe(200);
    expect((await owner.tool("files.write", edit, spaceId)).status).toBe(409);
    expect((await as(priya.cookie)("director.overview")).status).toBe(403);
  });

  it("keeps track of the jobs it started, with what they ask, until it archives them", async () => {
    const director = await asDirector();
    const work = owner.server.superSpaceId;
    // A job the person starts themselves is theirs, not Director's work.
    const own = await owner.tool<{ id: string }>(
      "jobs.start",
      { message: { text: "draft the payroll note" }, title: "Payroll note" },
      work,
    );
    const me = await owner.tool<{ person: { id: string } }>("people.me", {});
    const ws = new WebSocket(`${owner.server.url.replace("http", "ws")}/api/v1/stream`, {
      headers: { cookie: owner.cookie(), origin: owner.server.url },
    });
    await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
    let changes = 0;
    ws.on("message", (raw) => {
      if ((JSON.parse(String(raw)) as { event?: { scope?: string } }).event?.scope === undefined) changes++;
    });
    ws.send(JSON.stringify({ op: "sub", id: "d", topic: `director:${me.body.person.id}` }));
    // Let what came before go quiet, so the next change is the start's own.
    let before = -1;
    await waitFor(async () => {
      before = changes;
      await new Promise((r) => setTimeout(r, 400));
      return changes === before;
    });
    const started = await director(
      "jobs.start",
      { message: { text: "pick a release branch" }, title: "Release prep" },
      work,
    );
    const child = started.body.id as string;
    // Its person's chat is told at once, and the job is already listed.
    await waitFor(() => changes > before);
    ws.close();
    const first = (await owner.tool<{ items: { jobId: string }[] }>("director.work", {})).body.items;
    expect(first.map((i) => i.jobId)).toContain(child);
    expect(first.map((i) => i.jobId)).not.toContain(own.body.id);
    // Another admin's Director, and so their chat, has none of it.
    expect((await as(noor.cookie)("director.work")).body.items).not.toContainEqual(
      expect.objectContaining({ jobId: child }),
    );
    await waitFor(() => harness.sessions.some((s) => s.launch.jobId === child));
    harness.sessions
      .find((s) => s.launch.jobId === child)
      ?.emit({
        kind: "question.asked",
        data: {
          questionId: "q_branch",
          text: "Which branch?",
          choices: ["main", "release"],
          allowFreeText: false,
        },
      });
    type Work = {
      items: {
        jobId: string;
        title: string;
        status: string;
        waiting: { requestId: string; text: string }[];
      }[];
    };
    await waitFor(async () => {
      const listed = await director("director.work", {});
      return (listed.body as unknown as Work).items.some((i) => i.jobId === child && i.waiting.length === 1);
    });
    const overview = await director("director.overview", { spaceId: work });
    expect(overview.body).toMatchObject({
      spaces: [
        {
          id: work,
          resources: expect.arrayContaining([
            expect.objectContaining({ kind: "jobs", id: child, status: "waiting" }),
          ]),
        },
      ],
    });
    expect(JSON.stringify(overview.body)).not.toContain("Which branch?");
    // Its person sees the same list.
    const mine = await owner.tool<Work>("director.work", {});
    const item = mine.body.items.find((i) => i.jobId === child);
    expect(item).toMatchObject({ spaceId: work, title: "Release prep", status: "waiting" });
    expect(item?.waiting[0]).toMatchObject({ requestId: "q_branch", text: "Which branch?" });

    await director("jobs.archive", { jobId: child }, work);
    const after = await director("director.work", {});
    expect((after.body as unknown as Work).items.some((i) => i.jobId === child)).toBe(false);
  });

  it("marks what it makes as its own, and lists it under what Director did", async () => {
    const director = await asDirector();
    const work = owner.server.superSpaceId;
    const made = await director(
      "automations.create",
      {
        file: "nightly-notes",
        definition: {
          name: "Nightly notes",
          trigger: { schedule: "0 2 * * *", timezone: "UTC" },
          action: { type: "job", instruction: "Summarise the day" },
          run: { as: "space" },
        },
      },
      work,
    );
    expect(made.status).toBe(200);
    const mine = await owner.tool<{ id: string }>(
      "automations.create",
      {
        file: "my-notes",
        definition: {
          name: "My notes",
          trigger: { schedule: "0 3 * * *", timezone: "UTC" },
          action: { type: "job", instruction: "Summarise the day" },
          run: { as: "space" },
        },
      },
      work,
    );
    expect(mine.status).toBe(200);
    const list = await owner.tool<{ items: { id: string; createdVia?: string | null }[] }>(
      "automations.list",
      {},
      work,
    );
    expect(list.body.items.find((a) => a.id === made.body.id)?.createdVia).toBe("director");
    expect(list.body.items.find((a) => a.id === mine.body.id)?.createdVia).toBeNull();

    const got = await owner.tool<ToolBody>("director.get", {});
    const did = await owner.tool<{ items: { action: string; actor: { via?: string } }[] }>(
      "activity.list",
      { personal: true, via: "director" },
      got.body.spaceId as string,
    );
    expect(did.status).toBe(200);
    expect(did.body.items.length).toBeGreaterThan(0);
    expect(did.body.items.every((e) => e.actor.via === "director")).toBe(true);
    expect(did.body.items.some((e) => e.action === "automation.created")).toBe(true);
  });

  it("turns off and keeps its space", async () => {
    const res = await owner.tool<ToolBody>("director.disable", {});
    expect(res.body).toMatchObject({ enabled: false, state: "off", spaceId });
  });
});

it("steers an approval immediately and reports interrupted work across a clean restart", async () => {
  const secretKey = randomBytes(32);
  const pi = new FakeHarness("pi", { ...FAKE_CAPABILITIES, steering: true });
  const server = { adapters: () => new Map([["pi", pi]]) };
  const first = await startOwnerServer({ secretKey, server });
  let directorId = "";
  let child = "";
  try {
    const enabled = await first.tool<{ jobId: string }>("director.enable", {});
    directorId = enabled.body.jobId;
    await waitFor(() => pi.sessions.some((s) => s.launch.jobId === directorId));
    const director = pi.sessions.find((s) => s.launch.jobId === directorId);
    const endpoint = director?.launch.mcp.url.replace(/\/mcp\?tools=core$/, "");
    const res = await fetch(`${endpoint}/api/v1/spaces/${first.server.superSpaceId}/tools/jobs.start`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${director?.launch.mcp.token}` },
      body: JSON.stringify({ title: "Check release notes", message: { text: "Check the release notes" } }),
    });
    expect(res.status).toBe(200);
    child = ((await res.json()) as { id: string }).id;
    await waitFor(() => pi.sessions.some((s) => s.launch.jobId === child));
    pi.sessions
      .find((s) => s.launch.jobId === child)
      ?.emit({
        kind: "approval.requested",
        data: {
          approvalId: "apr_now",
          title: "Read notes",
          detail: "",
          options: [{ id: "allow", label: "Allow once", kind: "allow_once" }],
        },
      });
    await waitFor(
      () => director?.steered.some((m) => m.text.includes("apr_now")) ?? false,
      2000,
      "approval wake-up",
    );
  } finally {
    await first.server.stop();
  }
  pi.sessions.length = 0;
  const second = await startOwnerServer({ secretKey, server, dataDir: first.dataDir });
  try {
    const notes = () =>
      pi.sessions
        .filter((s) => s.launch.jobId === directorId)
        .flatMap((s) => s.sent.map((m) => m.message.text));
    await waitFor(
      () => notes().some((text) => text.includes(child) && text.includes("interrupted by a restart")),
      5000,
      "restart wake-up",
    );
    expect(notes().filter((text) => text.includes("interrupted by a restart"))).toHaveLength(1);
  } finally {
    await second.server.stop();
  }
});

it("wakes itself once when a person's job finishes, and keeps a delayed wake across a restart", async () => {
  const secretKey = randomBytes(32);
  const pi = new FakeHarness("pi", { ...FAKE_CAPABILITIES, steering: true });
  const server = { adapters: () => new Map([["pi", pi]]) };
  const first = await startOwnerServer({ secretKey, server });
  let directorId = "";
  const director = async (tool: string, input: unknown) => {
    const mcp = pi.sessions.find((s) => s.launch.jobId === directorId)?.launch.mcp;
    const res = await fetch(`${mcp?.url.replace(/\/mcp\?tools=core$/, "")}/api/v1/tools/${tool}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${mcp?.token}` },
      body: JSON.stringify(input),
    });
    return { status: res.status, body: (await res.json()) as ToolBody };
  };
  const wakes = async (base: OwnerServer) =>
    (await base.tool<{ items: { reason: string; status: string }[] }>("wakes.list", { includeEnded: true }))
      .body.items;
  try {
    const space = first.server.superSpaceId;
    directorId = (await first.tool<{ jobId: string }>("director.enable", {})).body.jobId;
    await waitFor(() => pi.sessions.some((s) => s.launch.jobId === directorId));
    const mine = await first.tool<{ id: string }>(
      "jobs.start",
      { message: { text: "Export the list" } },
      space,
    );
    await waitFor(() => pi.sessions.some((s) => s.launch.jobId === mine.body.id));
    const event = { type: "job.finished", spaceId: space, jobId: mine.body.id };
    expect((await director("wakes.create", { reason: "Tell them it is done", event })).status).toBe(200);
    const delay = { amount: 2, unit: "hours" };
    expect((await director("wakes.create", { reason: "Look again later", delay })).status).toBe(200);
    expect((await first.tool("wakes.create", { reason: "x", delay })).status).toBe(403);

    pi.sessions.find((s) => s.launch.jobId === mine.body.id)?.reply("Exported.");
    const told = () =>
      pi.sessions
        .filter((s) => s.launch.jobId === directorId)
        .flatMap((s) => [...s.steered.map((m) => m.text), ...s.sent.map((m) => m.message.text)])
        .filter((text) => text.includes("Tell them it is done"));
    await waitFor(() => told().length > 0, 15_000, "self-wake");
    expect(told()).toHaveLength(1);
    expect(told()[0]).toContain(mine.body.id);
  } finally {
    await first.server.stop();
  }
  const second = await startOwnerServer({ secretKey, server, dataDir: first.dataDir });
  try {
    expect((await wakes(second)).map((w) => [w.reason, w.status])).toEqual([
      ["Look again later", "pending"],
      ["Tell them it is done", "fired"],
    ]);
  } finally {
    await second.server.stop();
  }
});
