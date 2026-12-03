import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig } from "@turnpanel/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { buildGuestBinary, findGo } from "./runtime/guest-test-binary.js";
import { HostProcessRuntime } from "./runtime/host-process-runtime.js";
import { type RunningServer, startServer } from "./server.js";
import { hostCommand } from "./testing/host-command.js";
import { LineHarness } from "./testing/line-harness.js";
import { ownProxyPort } from "./testing/proxy-env.js";

// Two real servers in one process, each with its own data folder, linked over loopback with mutual TLS
// (cluster.md). Everything below goes through HTTP, the stream socket and the tool registry, as people do.

const go = findGo();
const harness = new LineHarness("pi", ["cat"]);

const sam = { name: "Sam Rivera", email: "sam@example.org", password: "lantern-orchard-91-kettle" };
const priya = { name: "Priya Shah", email: "priya@example.org", password: "velvet-harbor-47-lamp" };

interface Machine {
  server: RunningServer;
  dataDir: string;
  secretKey: Buffer;
  cookie: string;
}

async function boot(withRuntime: boolean, again?: { dataDir: string; secretKey: Buffer }): Promise<Machine> {
  const dataDir = again?.dataDir ?? mkdtempSync(join(tmpdir(), "tp-cluster-"));
  const secretKey = again?.secretKey ?? randomBytes(32);
  const runtime = withRuntime
    ? new HostProcessRuntime({
        baseDir: join(dataDir, "runtime"),
        guestBinary: buildGuestBinary(go as string, mkdtempSync(join(tmpdir(), "tp-guest-bin-"))),
      })
    : undefined;
  const server = await startServer({
    config: loadServerConfig({
      env: {
        TURNPANEL_DATA_DIR: dataDir,
        ...ownProxyPort,
      },
      platform: "darwin",
      home: dataDir,
    }),
    secretKey,
    listen: "127.0.0.1:0",
    ...(runtime ? { runtime } : {}),
    adapters: () => new Map([["pi", harness]]),
    cluster: {
      discovery: false,
      advertise: (port) => [`127.0.0.1:${port}`],
      // Generous on purpose: a slow machine (a CI runner on Windows) can hold the process up for seconds,
      // and a link or a node must not be called dead only because the test process itself was late.
      links: { backoffMs: 100, maxBackoffMs: 500, pingMs: 500, deadAfterMs: 6000 },
      presenceOfflineAfterMs: 6000,
      reconcileMs: 100,
    },
    log: () => {},
  });
  return { server, dataDir, secretKey, cookie: "" };
}

async function call(
  m: Machine,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
  // biome-ignore lint/suspicious/noExplicitAny: the tests read many different response shapes loosely
): Promise<{ status: number; body: any; headers: Headers }> {
  const res = await fetch(`${m.server.url}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", origin: m.server.url, cookie: m.cookie, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

async function signIn(m: Machine, who: { email: string; password: string }): Promise<void> {
  const res = await call(m, "/api/auth/sign-in/email", { email: who.email, password: who.password });
  expect(res.status).toBe(200);
  m.cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function eventually<T>(
  what: string,
  check: () => Promise<T | undefined | false> | T | undefined | false,
  ms = 20_000,
): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await check();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ""}`);
}

let a: Machine;
let b: Machine;
let priyaOnB: Machine;
let samOnB: Machine;
let regularSpace = "";
let jobId = "";

async function joinNode(from: Machine, joining: Machine, role: "voter" | "witness" = "voter"): Promise<void> {
  const made = await call(from, "/api/v1/tools/nodes.join", { role });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const attempt = await joining.server.clusterService.requestToJoin(made.body.invite as string);
  const approved = await Promise.all([
    call(from, "/api/v1/tools/nodes.approve", { node: joining.server.nodeId, code: attempt.code }),
    attempt.complete({ pollMs: 50 }),
  ]);
  expect(approved[0].status, JSON.stringify(approved[0].body)).toBe(200);
}

/** Opens the stream socket and resolves with the kinds of the first events of a job once `turn.ended` shows. */
function streamJob(m: Machine, jobId: string, until: string): Promise<string[]> {
  const ws = new WebSocket(`${m.server.url.replace("http", "ws")}/api/v1/stream`, {
    headers: { cookie: m.cookie, origin: m.server.url },
  });
  const seen: string[] = [];
  return new Promise<string[]>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Stream saw only ${seen.join(", ")}`)), 15_000);
    ws.on("open", () => ws.send(JSON.stringify({ op: "sub", id: "s1", topic: `job:${jobId}` })));
    ws.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.op === "error") return reject(new Error(frame.message));
      seen.push(frame.event.kind);
      if (frame.event.kind === until) {
        clearTimeout(timer);
        resolve(seen);
      }
    });
    ws.on("error", reject);
  }).finally(() => ws.close());
}

describe.skipIf(!go)("two nodes in one organization", () => {
  /** Two new servers, A with the owner signed in and B alone. Everything a failed attempt left behind is stopped. */
  async function freshPair(): Promise<void> {
    await b?.server.stop().catch(() => undefined);
    await a?.server.stop().catch(() => undefined);
    a = await boot(true);
    b = await boot(false);
    expect((await call(a, "/api/v1/setup", sam)).status).toBe(200);
    await signIn(a, sam);
  }

  beforeAll(freshPair, 120_000);

  afterAll(async () => {
    await b?.server.stop();
    await a?.server.stop();
  });

  it("joins node B by invite, with the same six words on both and an admin's approval", async ({ task }) => {
    // Joining changes both machines for good, so an attempt that is run again starts from two new ones
    // instead of finding B already half in the cluster.
    if (task.result?.retryCount) await freshPair();
    const made = await call(a, "/api/v1/tools/nodes.join", { role: "voter" });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const invite = made.body.invite as string;
    const attempt = await b.server.clusterService.requestToJoin(invite);
    const pending = await eventually("the request to show on A", async () => {
      const list = (await call(a, "/api/v1/tools/nodes.list", {})).body;
      return list.pending.length > 0 ? (list.pending as { code: string; nodeId: string }[]) : undefined;
    });
    expect(pending[0]?.code).toBe(attempt.code);
    const approved = await Promise.all([
      call(a, "/api/v1/tools/nodes.approve", { node: b.server.nodeId, code: attempt.code }),
      attempt.complete({ pollMs: 50 }),
    ]);
    expect(approved[0].status).toBe(200);
    await eventually(
      "both nodes to be linked and voting",
      async () => {
        const nodes = a.server.clusterService.nodes();
        return (
          nodes.length === 2 &&
          nodes.every((n) => n.role === "voter" && n.online) &&
          a.server.clusterService.raft.status().config?.voters.length === 2
        );
      },
      60_000,
    );
    expect(a.server.clusterService.replication.recording).toBe(true);
    expect(b.server.clusterService.replication.recording).toBe(true);
  }, 120_000);

  it("lets a person invited on A sign in on B", async () => {
    const invited = await call(a, "/api/v1/tools/people.invite", { email: priya.email, role: "member" });
    expect(invited.status).toBe(200);
    const token = new URL(invited.body.link).pathname.split("/").pop() as string;
    const accepted = await call(a, "/api/v1/invitations/accept", {
      token,
      name: priya.name,
      password: priya.password,
    });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    // The people table, the account and its password hash reach B through the log.
    // The account follows the user in the log, so wait for the password hash itself, not only the person.
    await eventually("Priya and her password to exist on B", () =>
      b.server.cluster.get(
        `select 1 as x from "account" a join "user" u on u.id = a.userId where u.email = ? and a.password is not null`,
        [priya.email],
      ),
    );
    priyaOnB = { ...b, cookie: "" };
    await signIn(priyaOnB, priya);
    const me = await call(priyaOnB, "/api/v1/tools/people.me", {});
    expect(me.body.person).toMatchObject({ name: "Priya Shah", role: "member" });
    // The session B just made is in A's copy too.
    await eventually("the session on A", () =>
      a.server.cluster.get(
        `select 1 as x from "session" s join "user" u on u.id = s.userId where u.email = ?`,
        [priya.email],
      ),
    );
  }, 60_000);

  it("lists a space created on A on B, and keeps working after B signs the owner in too", async () => {
    const created = await call(a, "/api/v1/tools/spaces.create", { name: "Field notes" });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    regularSpace = created.body.id as string;
    samOnB = { ...b, cookie: "" };
    await signIn(samOnB, sam);
    const listed = await eventually("the space on B", async () => {
      const r = await call(samOnB, "/api/v1/tools/spaces.list", {});
      return r.body.items.find((x: { id: string }) => x.id === regularSpace);
    });
    expect(listed).toMatchObject({ name: "Field notes" });
    // Both Super Spaces are in the directory as well.
    const all = (await call(samOnB, "/api/v1/tools/spaces.list", {})).body.items as { kind: string }[];
    expect(all.filter((x) => x.kind === "super")).toHaveLength(2);
  }, 60_000);

  it("forwards a tool call made on B to the space's home on A, where it is audited", async () => {
    await eventually(
      "the space to run",
      async () =>
        (await call(a, `/api/v1/spaces/${regularSpace}/tools/spaces.get`, {})).body.status === "running",
    );
    const before = a.server.audit.query({ action: "tool.called" }).events.length;
    const started = await call(samOnB, `/api/v1/spaces/${regularSpace}/tools/jobs.start`, {
      message: { text: "hello from the other node" },
    });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    jobId = started.body.id as string;
    // The job lives on A, not B.
    expect(
      a.server.spaces.get(regularSpace).db.get("select 1 as x from jobs where id = ?", [jobId]),
    ).toBeDefined();
    const events = a.server.audit.query({ action: "tool.called" }).events;
    expect(events.length).toBeGreaterThan(before);
    const me = (await call(samOnB, "/api/v1/tools/people.me", {})).body.person.id as string;
    const forwarded = events.find(
      (e) =>
        e.actor.id === me && e.context?.space === regularSpace && JSON.stringify(e).includes("jobs.start"),
    );
    expect(forwarded, JSON.stringify(events.slice(0, 2))).toBeDefined();
    // B only passed the call on: the record of what ran is A's.
    expect(
      b.server.audit
        .query({ action: "tool.called" })
        .events.some((e) => JSON.stringify(e).includes("jobs.start")),
    ).toBe(false);
  }, 60_000);

  it("streams a job that runs on A to a client connected to B", async () => {
    const kinds = await streamJob(samOnB, jobId, "message.assistant");
    expect(kinds.slice(0, 3)).toEqual(["job.created", "turn.started", "message.user"]);
    expect(kinds).toContain("message.assistant");
  }, 60_000);

  it("keeps validating existing sessions on B while A is down, and sends B's own writes when A returns", async () => {
    const aDir = { dataDir: a.dataDir, secretKey: a.secretKey };
    await a.server.stop();
    expect((await call(priyaOnB, "/api/v1/tools/people.me", {})).body.person).toMatchObject({
      name: "Priya Shah",
    });
    // A new sign-in works too: the session is made on B at once and waits for the primary.
    const second: Machine = { ...b, cookie: "" };
    await signIn(second, priya);
    expect((await call(second, "/api/v1/tools/people.me", {})).status).toBe(200);
    expect(b.server.clusterService.replication.pending()).toBeGreaterThan(0);
    // A comes back; B's waiting change reaches it.
    a = await boot(true, aDir);
    await eventually("B's session on A", () => {
      const n = a.server.cluster.get<{ n: number }>(
        `select count(*) as n from "session" s join "user" u on u.id = s.userId where u.email = ?`,
        [priya.email],
      )?.n;
      return n === 2;
    });
    await eventually("B's outbox to empty", () => b.server.clusterService.replication.pending() === 0);
  }, 90_000);
});

describe("three voters", () => {
  const machines: Machine[] = [];

  beforeAll(async () => {
    const [x, y, z] = [await boot(false), await boot(false), await boot(false)] as [
      Machine,
      Machine,
      Machine,
    ];
    machines.push(x, y, z);
    expect((await call(x, "/api/v1/setup", sam)).status).toBe(200);
    await signIn(x, sam);
    await joinNode(x, y);
    await eventually("two voters", () => x.server.clusterService.raft.status().config?.voters.length === 2);
    await joinNode(x, z);
    await eventually("three voters", () => x.server.clusterService.raft.status().config?.voters.length === 3);
    // Sam signs in everywhere while all three are up.
    for (const m of [y, z]) await signIn(m, sam);
  }, 120_000);

  afterAll(async () => {
    for (const m of machines) await m.server.stop().catch(() => undefined);
  });

  it("keeps the directory writable when the primary goes down", async () => {
    const primary = machines.find((m) => m.server.clusterService.raft.isLeader()) as Machine;
    expect(primary).toBeDefined();
    const survivors = machines.filter((m) => m !== primary);
    await primary.server.stop();
    await eventually(
      "a new primary",
      () => survivors.some((m) => m.server.clusterService.raft.isLeader()),
      30_000,
    );
    const [first, second] = survivors as [Machine, Machine];
    // A write on a node that is not the primary goes to the new primary and reaches the other survivor.
    const invited = await call(first, "/api/v1/tools/people.invite", { email: priya.email, role: "member" });
    expect(invited.status, JSON.stringify(invited.body)).toBe(200);
    await eventually("the invitation on the other survivor", () =>
      second.server.cluster.get("select 1 as x from invitations where email = ?", [priya.email]),
    );
    const written = await call(second, "/api/v1/tools/people.invite", {
      email: "sam.two@example.org",
      role: "member",
    });
    expect(written.status, JSON.stringify(written.body)).toBe(200);
    await eventually("the second invitation on the first survivor", () =>
      first.server.cluster.get("select 1 as x from invitations where email = ?", ["sam.two@example.org"]),
    );
  }, 90_000);
});

describe("joining and leaving with the host commands", () => {
  let x: Machine;
  let y: Machine;

  beforeAll(async () => {
    [x, y] = [await boot(false), await boot(false)] as [Machine, Machine];
    expect((await call(x, "/api/v1/setup", sam)).status).toBe(200);
    await signIn(x, sam);
  }, 60_000);

  afterAll(async () => {
    await y?.server.stop();
    await x?.server.stop();
  });

  it("joins a node with `cluster join` and `cluster approve`, then lets it go with `cluster leave`", async () => {
    const made = await call(x, "/api/v1/tools/nodes.join", { role: "voter" });
    const joining = hostCommand(y.dataDir, "cluster join", [made.body.invite as string]);
    // The new node prints the words to compare; approve from the existing node's socket, no node named.
    const approved = await eventually("the request to be approvable", async () => {
      const r = await hostCommand(x.dataDir, "cluster approve");
      return r.code === 0 ? r : undefined;
    });
    expect(approved.out).toContain("Approved");
    const joined = await joining;
    expect(joined.code, joined.err).toBe(0);
    expect(joined.out).toContain("Joined");
    expect(joined.out).toMatch(/Both screens must show these words/);

    await eventually(
      "both to be voters",
      () => x.server.clusterService.raft.status().config?.voters.length === 2,
    );
    const status = await hostCommand(x.dataDir, "status");
    expect(status.out).toContain("Cluster: 2 nodes");

    await eventually("the link to be up", () => y.server.clusterService.nodes().every((n) => n.online));
    const left = await hostCommand(y.dataDir, "cluster leave");
    expect(left.code, left.err).toBe(0);
    expect(left.out).toContain("left the cluster");
    await eventually("the node to be marked removed on x", () =>
      x.server.cluster.get("select 1 as x from nodes where id = ? and removed_at is not null", [
        y.server.nodeId,
      ]),
    );
  }, 60_000);
});
