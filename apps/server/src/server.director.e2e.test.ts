import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FakeHarness } from "./testing/fake-harness.js";
import { type OwnerServer, startOwnerServer, waitFor } from "./testing/owner-server.js";

/**
 * Director (director.md): an organization admin's personal agent, in a Director space on the host that only its
 * person reaches. Runs on any machine: the space has no VM.
 */

vi.setConfig({ testTimeout: 30_000 });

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
    owner = await startOwnerServer({ server: { adapters: () => new Map([["pi", harness]]) } });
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
    expect(launch?.guidance?.join("\n")).toMatch(/Director/);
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

  it("starts over with a new conversation", async () => {
    const res = await owner.tool<ToolBody>("director.reset", {});
    expect(res.status).toBe(200);
    expect(res.body.jobId).not.toBe(jobId);
    expect(res.body.spaceId).toBe(spaceId);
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

  it("turns off and keeps its space", async () => {
    const res = await owner.tool<ToolBody>("director.disable", {});
    expect(res.body).toMatchObject({ enabled: false, state: "off", spaceId });
  });
});
