import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { HostLauncher } from "./harnesses/host-launcher.js";
import { FakeHarness, settle } from "./testing/fake-harness.js";
import { type OwnerServer, startOwnerServer, waitFor } from "./testing/owner-server.js";

/**
 * Local spaces (space-runtime.md, "Local spaces"): no VM, so this runs on any machine. Jobs, files and harness
 * folders run on the host with folders of the space's own; only workspace admins may create one or be in one.
 */

vi.setConfig({ testTimeout: 30_000 });

const STDIO_SERVER = join(import.meta.dirname, "integrations", "testing", "stdio-server.mjs");

const harness = new FakeHarness("pi");
let owner: OwnerServer;
let localId = "";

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
  const me = await as(await signedIn(email, password))("people.me");
  return { id: (me.body.person as { id: string }).id, cookie: await signedIn(email, password) };
};

let priya: { id: string; cookie: string };
let noor: { id: string; cookie: string };

describe("a local space", () => {
  beforeAll(async () => {
    owner = await startOwnerServer({ server: { adapters: () => new Map([["pi", harness]]) } });
    priya = await join_("priya@example.org", "Priya Shah", "member", "marigold-harbour-77-lamp");
    noor = await join_("noor@example.org", "Noor Haddad", "admin", "copper-meadow-42-violin");
  }, 60_000);

  afterAll(async () => {
    await owner?.server.stop();
  });

  it("is refused until the admin says they understand it runs with no sandbox", async () => {
    const res = await owner.tool<ToolBody>("spaces.create", { name: "Lab", runtime: "host" });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/no sandbox/);
  });

  it("is refused to an organization member", async () => {
    const res = await as(priya.cookie)("spaces.create", {
      name: "Mine",
      runtime: "host",
      hostRisksAccepted: true,
    });
    expect(res.status).toBe(403);
  });

  it("is created by an organization admin on a node without VMs, and runs at once", async () => {
    const res = await owner.tool<{ id: string; kind: string; status: string; role: string }>(
      "spaces.create",
      {
        name: "Lab",
        runtime: "host",
        hostRisksAccepted: true,
      },
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ kind: "local", status: "running", role: "admin" });
    localId = res.body.id;
    const audit = await owner.tool<{ items: { details?: { kind?: string } }[] }>("audit.query", {
      action: "space.created",
    });
    expect(audit.body.items.some((e) => e.details?.kind === "local")).toBe(true);
  });

  it("is reached by every organization admin and by no member", async () => {
    const forNoor = await as(noor.cookie)("spaces.list");
    expect((forNoor.body.items as { id: string }[]).map((s) => s.id)).toContain(localId);
    const forPriya = await as(priya.cookie)("spaces.list");
    expect((forPriya.body.items as { id: string }[]).map((s) => s.id)).not.toContain(localId);
    expect((await as(priya.cookie)("spaces.get", {}, localId)).status).toBe(404);
  });

  it("takes only organization admins as members", async () => {
    const refused = await owner.tool<ToolBody>(
      "space.members.set",
      { personId: priya.id, role: "viewer" },
      localId,
    );
    expect(refused.status).toBe(403);
    expect(refused.body.message).toMatch(/Only organization admins/);
    const ok = await owner.tool("space.members.set", { personId: noor.id, role: "admin" }, localId);
    expect(ok.status).toBe(200);
    // An invitation can't bring a member in either.
    const invite = await owner.tool<ToolBody>("people.invite", {
      email: "ola@example.org",
      role: "member",
      spaces: [{ spaceId: localId, role: "member" }],
    });
    expect(invite.status).toBe(403);
  });

  it("keeps a demoted admin out, whatever the membership row says", async () => {
    await owner.tool("people.setRole", { personId: noor.id, role: "member" });
    const list = await as(noor.cookie)("spaces.list");
    expect((list.body.items as { id: string }[]).map((s) => s.id)).not.toContain(localId);
    await owner.tool("people.setRole", { personId: noor.id, role: "admin" });
  });

  it("runs a job on the host with folders of its own, not Computer's", async () => {
    const before = harness.sessions.length;
    const started = await owner.tool<{ id: string }>("jobs.start", { message: { text: "Hello" } }, localId);
    expect(started.status).toBe(200);
    await waitFor(() => harness.sessions.length > before, 10_000, "the harness to start");
    const launch = harness.last.launch;
    const dir = join(owner.dataDir, "spaces", localId);
    expect(launch.launcher).toBeInstanceOf(HostLauncher);
    expect(launch.workdir).toBe(join(dir, "work"));
    expect(launch.home.startsWith(join(dir, "home"))).toBe(true);
    expect(launch.workdir.startsWith(join(owner.dataDir, "super"))).toBe(false);
    // The harness calls TurnPanel on the loopback listener, as Computer's do.
    expect(launch.mcp.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    harness.last.reply("Hi.");
    await settle();
  });

  it("authenticates service heartbeats and revokes the token on restart and stop", async () => {
    const credentialFile = join(owner.dataDir, "spaces", localId, "work", "heartbeat-credential.json");
    const started = await owner.tool<{ service: { id: string } }>(
      "services.create",
      {
        definition: {
          name: "heartbeat",
          runAs: "space",
          command: [
            process.execPath,
            "-e",
            `const { TURNPANEL_URL: url, TURNPANEL_TOKEN: token } = process.env;
              fetch(url + "/api/v1/tools/jobs.subAgentOptions", {
                method: "POST",
                headers: { "content-type": "application/json", authorization: "Bearer " + token },
                body: "{}",
              }).then(async (response) => {
                await response.body?.cancel();
                require("node:fs").writeFileSync(
                  process.argv[1], JSON.stringify({ url, token, status: response.status }), { mode: 0o600 },
                );
                setInterval(() => {}, 1000);
              });`,
            credentialFile,
          ],
        },
      },
      localId,
    );
    expect(started.status).toBe(200);
    const { id } = started.body.service;
    const credential = async (prior?: string) => {
      let current: { url: string; token: string; status: number } | undefined;
      await waitFor(
        () => {
          try {
            current = JSON.parse(readFileSync(credentialFile, "utf8"));
            return Boolean(current?.token && current.token !== prior);
          } catch {
            return false;
          }
        },
        5_000,
        "a fresh service credential",
      );
      if (!current) throw new Error("Service credential is missing");
      return current;
    };
    const heartbeat = async ({ url, token }: Awaited<ReturnType<typeof credential>>) => {
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const response = await fetch(`${url}/api/v1/tools/jobs.subAgentOptions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: "{}",
      });
      await response.body?.cancel();
      return response.status;
    };

    const first = await credential();
    expect(first.status).toBe(200);
    expect((await owner.tool("services.restart", { id }, localId)).status).toBe(200);
    const second = await credential(first.token);
    expect(await heartbeat(first)).toBe(401);
    expect(second.status).toBe(200);
    expect((await owner.tool("services.stop", { id }, localId)).status).toBe(200);
    expect(await heartbeat(second)).toBe(401);
  });

  it("starts a member-owned job from an approved service", async () => {
    const created = await owner.tool<{ service: { id: string; authorization: { revision: string } } }>(
      "services.create",
      {
        definition: {
          name: "member-job-probe",
          command: [
            process.execPath,
            "-e",
            `
            fetch(process.env.TURNPANEL_URL + "/api/v1/tools/jobs.start", {
              method: "POST",
              headers: {
                authorization: "Bearer " + process.env.TURNPANEL_TOKEN,
                "content-type": "application/json",
              },
              body: JSON.stringify({ message: { text: "Authorized service" } }),
            }).then(async (response) => {
              const body = await response.json();
              console.log(JSON.stringify({ status: response.status, ownerId: body.ownerId }));
            });`,
          ],
          restart: { policy: "never" },
        },
      },
      localId,
    );
    expect(created.status).toBe(200);
    expect(created.body.service).toMatchObject({ status: "stopped", authorization: { state: "pending" } });
    const { id, authorization } = created.body.service;
    const approved = await owner.tool<{ service: { authorization: { personId: string } } }>(
      "services.consent",
      { id, grant: true, revision: authorization.revision },
      localId,
    );
    expect(approved.status).toBe(200);
    let output: string | undefined;
    await waitFor(
      async () => {
        const logs = await owner.tool<{ lines: { stream: string; text: string }[] }>(
          "services.logs",
          { id },
          localId,
        );
        output = logs.body.lines.find((line) => line.stream === "stdout")?.text;
        return output !== undefined;
      },
      5_000,
      "a service-launched job",
    );
    expect(approved.body.service.authorization.personId).toBeTruthy();
    expect(JSON.parse(output ?? "{}")).toEqual({
      status: 200,
      ownerId: approved.body.service.authorization.personId,
    });
  });

  it.skipIf(process.platform === "win32")("keeps app grants for both space and member services", async () => {
    const created = await owner.tool<{ appId: string; files: { path: string; content: string }[] }>(
      "apps.create",
      { name: "Service app fixture" },
      localId,
    );
    expect(created.status).toBe(200);
    const { appId, files } = created.body;
    const manifestFile = files.find((file) => file.path === "manifest.json");
    if (!manifestFile) throw new Error("App manifest is missing");
    const manifest = {
      ...JSON.parse(manifestFile.content),
      tools: [{ name: "read_config", description: "Read a fixture setting.", program: "read-config" }],
    };
    const request = `async (tool, input) => {
      const response = await fetch(process.env.TURNPANEL_URL + "/api/v1/tools/" + tool, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + process.env.TURNPANEL_TOKEN },
        body: JSON.stringify(input),
      });
      return { status: response.status, body: await response.json() };
    }`;
    const written = await owner.tool<{ problems: string[] }>(
      "apps.write",
      {
        appId,
        files: [
          { path: "manifest.json", content: JSON.stringify(manifest) },
          {
            path: "bin/read-config",
            content: `#!${process.execPath}
              const call = ${request};
              Promise.all([
                call("db.query", { sql: "select 'ready' as setting" }),
                call("storage.get", { scope: "person", key: "private" }),
                call("files.read", { path: "/work/private.txt" }),
              ]).then((results) => console.log(JSON.stringify(results)));`,
          },
        ],
      },
      localId,
    );
    expect(written.body.problems).toEqual([]);
    const installed = await owner.tool<{ status: string }>("apps.install", { appId }, localId);
    expect(installed.status).toBe(200);
    expect(installed.body.status).toBe("installed");

    const started = await owner.tool<{ service: { id: string } }>(
      "services.create",
      {
        definition: {
          name: "app-db-probe",
          runAs: "space",
          command: [
            process.execPath,
            "-e",
            `(${request})(${JSON.stringify(`apps.${appId}.read_config`)}, {})
              .then((result) => console.log(JSON.stringify(result)));`,
          ],
          restart: { policy: "never" },
        },
      },
      localId,
    );
    expect(started.status).toBe(200);
    const { id } = started.body.service;
    const output = async (index: number) => {
      let line: string | undefined;
      await waitFor(
        async () => {
          const logs = await owner.tool<{ lines: { stream: string; text: string }[] }>(
            "services.logs",
            { id },
            localId,
          );
          line = logs.body.lines.filter((entry) => entry.stream === "stdout")[index]?.text;
          return line !== undefined;
        },
        5_000,
        "app tool output from the service",
      );
      return JSON.parse(line ?? "{}");
    };
    expect(await output(0)).toMatchObject({
      status: 200,
      body: [
        { status: 200, body: { rows: [{ setting: "ready" }] } },
        { status: 401, body: { code: "unauthenticated" } },
        { status: 403, body: { code: "forbidden" } },
      ],
    });
    const stopped = await owner.tool<{ service: { authorization: { revision: string } } }>(
      "services.stop",
      { id },
      localId,
    );
    const approved = await owner.tool(
      "services.consent",
      { id, grant: true, revision: stopped.body.service.authorization.revision },
      localId,
    );
    expect(approved.status).toBe(200);
    expect((await owner.tool("services.start", { id }, localId)).status).toBe(200);
    expect(await output(1)).toMatchObject({
      status: 200,
      body: [
        { status: 200, body: { rows: [{ setting: "ready" }] } },
        { status: 200, body: { found: false } },
        { status: 403, body: { code: "forbidden" } },
      ],
    });
  });

  it("starts a local (stdio) MCP server on the host, in the space's own folder", async () => {
    // A space without a VM has no /space: the server used to be started there, and failed with ENOENT.
    const connected = await owner.tool<{ id: string }>(
      "integrations.connect",
      {
        target: "custom",
        route: "stdio",
        settings: { name: "fixture", command: process.execPath, args: [STDIO_SERVER] },
      },
      localId,
    );
    expect(connected.status).toBe(200);
    let tools: string[] = [];
    await waitFor(
      async () => {
        const res = await owner.tool<{ items: { name: string }[] }>(
          "integrations.tools",
          { connectionId: connected.body.id },
          localId,
        );
        tools = (res.body.items ?? []).map((t) => t.name);
        return tools.length > 0;
      },
      10_000,
      "the stdio server's tools",
    );
    expect(tools).toContain("int.fixture.whoami");
    const list = await owner.tool<{ items: { id: string; state: string; lastError: string | null }[] }>(
      "integrations.list",
      {},
      localId,
    );
    expect(list.body.items.find((i) => i.id === connected.body.id)).toMatchObject({
      state: "connected",
      lastError: null,
    });
  });

  it("maps a job's real host paths back to /work and /space, and keeps TurnPanel's data closed", async () => {
    const dir = join(owner.dataDir, "spaces", localId);
    const wrote = await owner.tool(
      "files.write",
      { path: join(dir, "work", "notes.md"), content: "field notes" },
      localId,
    );
    expect(wrote.status).toBe(200);
    const read = await owner.tool<{ content: string }>("files.read", { path: "/work/notes.md" }, localId);
    expect(read.body.content).toBe("field notes");
    await owner.tool("files.write", { path: "/space/plan.md", content: "plan" }, localId);
    expect(existsSync(join(dir, "folder", "plan.md"))).toBe(true);

    const elsewhere = join(mkdtempSync(join(tmpdir(), "tp-local-host-")), "hello.txt");
    writeFileSync(elsewhere, "from the computer");
    const outside = await owner.tool<{ content: string }>("files.read", { path: elsewhere }, localId);
    expect(outside.body.content).toBe("from the computer");
    const closed = await owner.tool<ToolBody>("files.read", { path: join(owner.dataDir, "super") }, localId);
    expect(closed.status).toBe(403);
  });

  it("has no VM, network policy, resources, shared folders, terminal or move", async () => {
    const refusals = await Promise.all([
      owner.tool<ToolBody>("space.stop", {}, localId),
      owner.tool<ToolBody>("spaces.update", { networkPolicy: { mode: "offline" } }, localId),
      owner.tool<ToolBody>("space.resources.set", { vcpus: 2 }, localId),
      owner.tool<ToolBody>("space.folders.add", { hostPath: tmpdir(), mode: "ro" }, localId),
      owner.tool<ToolBody>("terminal.open", { cols: 80, rows: 24 }, localId),
    ]);
    for (const r of refusals) expect(r.status).toBe(409);
  });

  it("can be renamed and archived like any space", async () => {
    expect((await owner.tool("spaces.update", { name: "Bench" }, localId)).status).toBe(200);
    const archived = await owner.tool<{ status: string }>("spaces.archive", {}, localId);
    expect(archived.body.status).toBe("stopped");
    const restored = await owner.tool<{ status: string }>("spaces.archive", { restore: true }, localId);
    expect(restored.body.status).toBe("running");
  });

  it("is deleted with its folders", async () => {
    const dir = join(owner.dataDir, "spaces", localId);
    expect(existsSync(join(dir, "work", "notes.md"))).toBe(true);
    const first = await owner.tool<{ confirmationToken: string; willDelete: string }>(
      "spaces.delete",
      {},
      localId,
    );
    expect(first.body.willDelete).toMatch(/folders on this computer/);
    const done = await owner.tool<{ deleted: boolean }>(
      "spaces.delete",
      { confirmationToken: first.body.confirmationToken },
      localId,
    );
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.deleted).toBe(true);
    expect(existsSync(dir)).toBe(false);
    // Computer's folders are untouched.
    expect(existsSync(join(owner.dataDir, "super"))).toBe(true);
  });
});
