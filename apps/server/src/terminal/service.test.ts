import type { Job, Principal, terminalTools } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import { TerminalScreen } from "../harnesses/terminal-screen.js";
import { GuestUsers } from "../runtime/guest-users.js";
import type { GuestAgentClient, GuestProcess, ProcessExit } from "../runtime/types.js";
import { type TerminalDeps, TerminalService } from "./service.js";

/** A pty process the test feeds and ends by hand. */
function fakeProcess(procId: string) {
  const queue: Uint8Array[] = [];
  let wake: (() => void) | undefined;
  let done = false;
  let finish: (exit: ProcessExit | null) => void = () => {};
  const exited = new Promise<ProcessExit | null>((r) => {
    finish = r;
  });
  const output = {
    procId,
    stream: 1,
    lastAckedSeq: 0,
    lost: [],
    async *[Symbol.asyncIterator]() {
      while (true) {
        const next = queue.shift();
        if (next) {
          yield next;
          continue;
        }
        if (done) return;
        await new Promise<void>((r) => {
          wake = r;
        });
      }
    },
  };
  const proc: GuestProcess = { procId, stream: 1, pid: 42, output, errors: null, exited };
  return {
    proc,
    write(text: string) {
      queue.push(new TextEncoder().encode(text));
      wake?.();
    },
    end(code: number) {
      done = true;
      wake?.();
      finish({ code, signal: null } as ProcessExit);
    },
  };
}

type EnvDep = NonNullable<ConstructorParameters<typeof TerminalService>[0]["env"]>;

function setup(
  env?: EnvDep,
  opts: { ended?: (terminalId: string) => void; failStart?: boolean; deps?: Partial<TerminalDeps> } = {},
) {
  const procs: ReturnType<typeof fakeProcess>[] = [];
  const inputs: string[] = [];
  const started: { env: Record<string, string>; user: string; jobId?: string }[] = [];
  const resizes: { opened: unknown; sent: [number, number][] } = { opened: undefined, sent: [] };
  const agent = {
    ensureUser: async () => {},
    onConnection: () => () => {},
    startProcess: async (o: { pty?: unknown; env: Record<string, string>; user: string; jobId?: string }) => {
      if (opts.failStart) throw new Error("the VM went away");
      started.push({ env: o.env, user: o.user, ...(o.jobId ? { jobId: o.jobId } : {}) });
      resizes.opened = o.pty;
      const p = fakeProcess(`proc_${procs.length + 1}`);
      procs.push(p);
      return p.proc;
    },
    listProcesses: async () =>
      procs.map((p, i) => ({
        procId: p.proc.procId,
        jobId: started[i]?.jobId,
        label: "terminal",
        pty: true,
      })),
    input: async (_id: string, text: string) => {
      inputs.push(text);
    },
    resize: async (_procId: string, cols: number, rows: number) => {
      resizes.sent.push([cols, rows]);
    },
    signal: async (procId: string) => {
      procs.find((p) => p.proc.procId === procId)?.end(129);
    },
  } as unknown as GuestAgentClient;
  const service = new TerminalService({
    agent: (spaceId) => (spaceId === "spc_vm" ? agent : undefined),
    linuxUser: () => "sam",
    users: new GuestUsers(() => ({ uid: 1001, displayName: "Sam Rivera" })),
    onHost: (spaceId) => spaceId === "spc_super",
    ...(env ? { env } : {}),
    ...(opts.ended ? { ended: opts.ended } : {}),
    ...opts.deps,
  });
  return { service, procs, resizes, started, inputs };
}

const sam: Principal = { caller: "session", personId: "per_sam", spaces: "all", origin: "local" };
const priya: Principal = { caller: "session", personId: "per_priya", spaces: "all", origin: "local" };
const tick = () => new Promise((r) => setTimeout(r, 0));
/** Lets the output the fake shell produced get through the server's screen. */
const settled = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5));
};

/** What a client that applies these events in order shows: the replay first, then each output. */
async function screenOf(events: unknown[]): Promise<string> {
  const screen = new TerminalScreen({ cols: 80, rows: 24 }, { unicode11: true });
  for (const e of events as terminalTools.TerminalEvent[]) {
    if (e.type !== "replay" && e.type !== "output") continue;
    screen.write(Buffer.from(e.data, "base64"));
  }
  await screen.settled();
  const text = screen.text();
  screen.dispose();
  return text;
}

describe("the shell's environment", () => {
  it("gets what the person's jobs get, asked for each time a terminal opens", async () => {
    const asked: { spaceId: string; personId: string; user: string; terminalId: string }[] = [];
    // Stands in for the space's delivery: a space variable, a space secret, and Sam's own GitHub sign-in.
    const { service, started } = setup(async (o) => {
      asked.push(o);
      return {
        DEPLOY_REGION: "eu-west",
        API_KEY: "sk_fictional_space_0042",
        ...(o.personId === "per_sam" ? { GH_TOKEN: "ghp_fictional0042", GIT_CONFIG_COUNT: "2" } : {}),
      };
    });
    const a = await service.open(sam, "spc_vm", { cols: 80, rows: 24 });
    await service.open(priya, "spc_vm", { cols: 80, rows: 24 });
    expect(asked.map((o) => [o.spaceId, o.personId, o.user])).toEqual([
      ["spc_vm", "per_sam", "sam"],
      ["spc_vm", "per_priya", "sam"],
    ]);
    expect(asked[0]?.terminalId).toBe(a.terminalId);
    expect(started[0]?.env).toMatchObject({
      DEPLOY_REGION: "eu-west",
      API_KEY: "sk_fictional_space_0042",
      GH_TOKEN: "ghp_fictional0042",
      GIT_CONFIG_COUNT: "2",
      TERM: "xterm-256color",
    });
    // The space's variables reach everyone's shell; someone else's sign-in never does.
    expect(started[1]?.env).toMatchObject({ DEPLOY_REGION: "eu-west" });
    expect(started[1]?.env).not.toHaveProperty("GH_TOKEN");
  });

  it("reads them again on every open, so a variable added since reaches the next terminal", async () => {
    let region = "eu-west";
    const { service, started } = setup(() => ({ DEPLOY_REGION: region }));
    await service.open(sam, "spc_vm", { cols: 80, rows: 24 });
    region = "us-east";
    await service.open(sam, "spc_vm", { cols: 80, rows: 24 });
    expect(started.map((s) => s.env.DEPLOY_REGION)).toEqual(["eu-west", "us-east"]);
  });

  it("runs the shell as the terminal's job, and lets what was set up for it go when it ends", async () => {
    const ended: string[] = [];
    const { service, started, procs } = setup(() => ({}), { ended: (id) => ended.push(id) });
    const t = await service.open(sam, "spc_vm", { cols: 80, rows: 24 });
    // File secrets are written for the terminal's id; the guest removes them when its processes end.
    expect(started[0]?.jobId).toBe(t.terminalId);
    expect(ended).toEqual([]);
    procs[0]?.end(0);
    await settled();
    expect(ended).toEqual([t.terminalId]);
  });

  it("lets what was set up go when the shell can't start", async () => {
    const ended: string[] = [];
    const { service } = setup(() => ({ DEPLOY_REGION: "eu-west" }), {
      ended: (id) => ended.push(id),
      failStart: true,
    });
    await expect(service.open(sam, "spc_vm", { cols: 80, rows: 24 })).rejects.toThrow("the VM went away");
    expect(ended).toHaveLength(1);
  });
});

describe("terminal.list", () => {
  it("lists only the caller's terminals in that space, and marks one that ended", async () => {
    const { service, procs } = setup();
    const a = await service.open(sam, "spc_vm", { cols: 80, rows: 24 });
    const b = await service.open(sam, "spc_vm", { cols: 80, rows: 24, cwd: "/work" });
    await service.open(priya, "spc_vm", { cols: 80, rows: 24 });

    const listed = service.list(sam, "spc_vm");
    expect(listed.map((t) => t.terminalId)).toEqual([a.terminalId, b.terminalId]);
    expect(listed[0]).toMatchObject({
      topic: `terminal:spc_vm:${a.terminalId}`,
      cwd: "/home/sam",
      running: true,
    });
    expect(listed[1]?.cwd).toBe("/work");
    expect(service.list(sam, "spc_other")).toEqual([]);

    procs[0]?.end(0);
    await tick();
    await tick();
    expect(service.list(sam, "spc_vm").find((t) => t.terminalId === a.terminalId)?.running).toBe(false);
    await service.stopAll();
  });

  it("replays the screen to a new subscriber, then the exit", async () => {
    const { service, procs } = setup();
    const t = await service.open(sam, "spc_vm", { cols: 80, rows: 24 });
    procs[0]?.write("hello ");
    procs[0]?.write("there");
    await settled();
    const seen: unknown[] = [];
    const stop = service.attach(sam, "spc_vm", t.terminalId, (e) => seen.push(e));
    expect(seen).toHaveLength(1);
    expect(await screenOf(seen)).toBe("hello there");
    procs[0]?.end(3);
    await settled();
    expect(seen.at(-1)).toEqual({ type: "exit", code: 3, signal: null });
    stop();
    expect(() => service.attach(priya, "spc_vm", t.terminalId, () => {})).toThrow(/isn't yours/);
  });

  it("refuses the Computer space and a space whose VM isn't running", async () => {
    const { service } = setup();
    await expect(service.open(sam, "spc_super", { cols: 80, rows: 24 })).rejects.toThrow(/no VM/);
    await expect(service.open(sam, "spc_off", { cols: 80, rows: 24 })).rejects.toThrow(/isn't running/);
  });
});

describe("the screen a subscriber gets", () => {
  it("reproduces what a redrawing program shows, which a raw byte tail would not", async () => {
    const { service, procs } = setup();
    const t = await service.open(sam, "spc_vm", { cols: 40, rows: 5 });
    // A spinner that rewrites its line, then colour, then a line that was cleared.
    procs[0]?.write("build: 10%\rbuild: 55%\r\n\x1b[32mok\x1b[0m\r\nscratch\r\x1b[2K");
    await settled();
    const seen: unknown[] = [];
    service.attach(sam, "spc_vm", t.terminalId, (e) => seen.push(e));
    expect(await screenOf(seen)).toBe("build: 55%\nok");
    const replay = Buffer.from((seen[0] as { data: string }).data, "base64").toString();
    expect(replay).not.toContain("10%");
    expect(replay).toContain("\x1b[");
    await service.stopAll();
  });

  it("never doubles or drops a chunk for a subscriber that attaches mid-stream", async () => {
    const { service, procs } = setup();
    const t = await service.open(sam, "spc_vm", { cols: 80, rows: 24 });
    const early: unknown[] = [];
    service.attach(sam, "spc_vm", t.terminalId, (e) => early.push(e));
    for (const word of ["one ", "two ", "three "]) procs[0]?.write(word);
    // Chunks are on the way to the screen but not all parsed when the second subscriber arrives.
    const late: unknown[] = [];
    service.attach(sam, "spc_vm", t.terminalId, (e) => late.push(e));
    for (const word of ["four ", "five"]) procs[0]?.write(word);
    await settled();
    expect(await screenOf(late)).toBe("one two three four five");
    expect(await screenOf(early)).toBe("one two three four five");
    expect(late[0]).toMatchObject({ type: "replay" });
    expect(late.slice(1).every((e) => (e as { type: string }).type === "output")).toBe(true);
    await service.stopAll();
  });

  it("sends the replay before anything else, even when there is no output yet", async () => {
    const { service } = setup();
    const t = await service.open(sam, "spc_vm", { cols: 80, rows: 24 });
    const seen: unknown[] = [];
    service.attach(sam, "spc_vm", t.terminalId, (e) => seen.push(e));
    expect(seen).toEqual([{ type: "replay", data: "" }]);
    await service.stopAll();
  });

  it("follows a resize, so the replay wraps the way the shell drew it", async () => {
    const { service, procs } = setup();
    const t = await service.open(sam, "spc_vm", { cols: 80, rows: 24 });
    service.input(sam, "spc_vm", t.terminalId, { resize: { cols: 12, rows: 24 } });
    procs[0]?.write("abcdefghijklmnop");
    await settled();
    const seen: unknown[] = [];
    service.attach(sam, "spc_vm", t.terminalId, (e) => seen.push(e));
    const replay = Buffer.from((seen[0] as { data: string }).data, "base64").toString();
    expect(replay).toContain("abcdefghijkl");
    expect(replay).toContain("mnop");
    await service.stopAll();
  });

  it("brings a size outside the limits inside them instead of refusing it", async () => {
    const { service, resizes } = setup();
    const t = await service.open(sam, "spc_vm", { cols: 9999, rows: 0 });
    expect(resizes.opened).toEqual({ cols: 500, rows: 24 });
    service.input(sam, "spc_vm", t.terminalId, { resize: { cols: 3, rows: 9999 } });
    service.input(sam, "spc_vm", t.terminalId, { resize: { cols: 120.7, rows: 40 } });
    await tick();
    expect(resizes.sent).toEqual([
      [10, 200],
      [120, 40],
    ]);
    await service.stopAll();
  });
});

describe("quick commands", () => {
  const director: Principal = {
    ...sam,
    caller: "director",
    origin: "internal",
    jobId: "job_director",
    directorSpaceId: "spc_director",
  };
  const opts = { command: "git status --short", cwd: "/space/project" };
  const allowed = { approve: async () => {}, mayRun: () => true };

  it("opens a personal shell without confusing Director with a target worker or taking over the person's shell", async () => {
    const { service, inputs } = setup(undefined, { deps: allowed });
    await expect(
      service.open(director, "spc_vm", { cols: 80, rows: 24, env: { PROJECT: "orchard" } }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    const personal = await service.open(sam, "spc_vm", { cols: 80, rows: 24 });
    const own = await service.open(director, "spc_vm", { cols: 80, rows: 24 });
    expect(service.list(director, "spc_vm")).toEqual(service.list(sam, "spc_vm"));
    await expect(service.send(director, "spc_vm", personal.terminalId, "other")).rejects.toMatchObject({
      code: "not_found",
    });
    await service.send(director, "spc_vm", own.terminalId, "pwd");
    expect(inputs).toEqual(["pwd"]);
    await service.stopAll();
  });
  it("approves at home, executes as the person in the target, and keeps the PTY private", async () => {
    const approve = vi.fn(allowed.approve);
    const env = vi.fn(() => ({ PROJECT: "orchard" }));
    const { service, procs, started } = setup(env, {
      deps: {
        ...allowed,
        approve,
        job: () => {
          throw new Error("No job in target");
        },
      },
    });
    const result = service.run(director, "spc_vm", opts);
    await tick();
    expect(approve).toHaveBeenCalledWith(
      "spc_director",
      "job_director",
      expect.stringMatching(/spc_vm.*project\)\ngit status --short/),
      "spc_vm",
    );
    expect(started[0]).toMatchObject({
      user: "sam",
      env: { PROJECT: "orchard" },
      jobId: expect.stringMatching(/^term_/),
    });
    expect(env).toHaveBeenCalledWith(
      expect.objectContaining({ spaceId: "spc_vm", personId: sam.personId, processJobId: started[0]?.jobId }),
    );
    expect(service.list(sam, "spc_vm")).toEqual([]);
    expect(service.list(priya, "spc_vm")).toEqual([]);
    procs[0]?.write(" M README.md\r\n");
    procs[0]?.end(0);
    expect(await result).toMatchObject({
      output: expect.stringContaining("README.md"),
      exitCode: 0,
      timedOut: false,
      truncated: false,
    });
  });

  it("never launches after denial, revoked access, or a job attempting to use the personal tool", async () => {
    for (const deps of [
      {
        ...allowed,
        approve: async () => {
          throw new Error("Denied");
        },
      },
      { ...allowed, mayRun: () => false },
    ]) {
      const { service, started } = setup(undefined, { deps });
      await expect(service.run(director, "spc_vm", opts)).rejects.toThrow();
      await expect(service.run({ ...director, caller: "job" }, "spc_vm", opts)).rejects.toThrow();
      expect(started).toHaveLength(0);
    }
  });

  it("stops a hung command and reports timeout even if it printed output", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { service, procs } = setup(undefined, { deps: allowed });
      const result = service.run(director, "spc_vm", opts);
      await vi.advanceTimersByTimeAsync(0);
      procs[0]?.write("waiting");
      await vi.advanceTimersByTimeAsync(30_100);
      expect(await result).toMatchObject({
        timedOut: true,
        exitCode: 129,
        output: expect.stringContaining("waiting"),
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

const agentSam: Principal = { ...sam, caller: "job", jobId: "job_build" };
const job = { id: "job_build", ownerId: "per_sam", workdir: "/work/demo", archivedAt: null } as Job;
function jobSetup(deps: Partial<TerminalDeps> = {}) {
  return setup(undefined, { deps: { job: () => job, ...deps } });
}

describe("shared job terminals", () => {
  it("keeps one process and screen for multiple viewers and refuses another job", async () => {
    const { service, procs } = jobSetup();
    const t = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24, command: "npm run dev" });
    const a: unknown[] = [],
      b: unknown[] = [];
    const detach = service.attach(sam, "spc_vm", t.terminalId, (e) => a.push(e));
    service.attach(priya, "spc_vm", t.terminalId, (e) => b.push(e));
    procs[0]?.write("\x1b[32mready at http://localhost:3000\x1b[0m\r\n");
    const read = await service.read(agentSam, "spc_vm", {
      sessionId: t.terminalId,
      waitFor: "ready",
      timeoutMs: 1000,
    });
    expect(read.matched).toBe(true);
    expect(read.output).not.toContain("\x1b");
    expect(read.output).toContain("localhost:3000");
    expect(await screenOf(a)).toEqual(await screenOf(b));
    expect(service.list(agentSam, "spc_vm")[0]).toMatchObject({
      jobId: "job_build",
      cwd: "/work/demo",
      title: "npm run dev",
    });
    expect(() =>
      service.attach({ ...agentSam, jobId: "job_other" }, "spc_vm", t.terminalId, () => {}),
    ).toThrow();
    detach();
    const reconnected: unknown[] = [];
    service.attach(sam, "spc_vm", t.terminalId, (e) => reconnected.push(e));
    expect(await screenOf(reconnected)).toContain("ready");
    expect(procs).toHaveLength(1);
    await service.closeJob("spc_vm", "job_build");
    await settled();
    expect(service.list(agentSam, "spc_vm")[0]?.running).toBe(false);
  });

  it("gates start and send, supports special keys and pauses input under person control", async () => {
    const approvals: string[] = [];
    const { service, inputs } = jobSetup({
      approve: async (_space, _job, action) => {
        approvals.push(action);
      },
    });
    const t = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 });
    await service.send(agentSam, "spc_vm", t.terminalId, "yes", ["Enter"]);
    expect(inputs).toEqual(["yes\r"]);
    expect(approvals).toHaveLength(2);
    expect(() => service.input(priya, "spc_vm", t.terminalId, { data: "no" })).toThrow(/read-only/);
    service.control(sam, "spc_vm", t.terminalId, true);
    await expect(service.send(agentSam, "spc_vm", t.terminalId, "no")).rejects.toThrow(/person controls/);
    service.control(sam, "spc_vm", t.terminalId, false);
    await service.send(agentSam, "spc_vm", t.terminalId, "", ["Ctrl-C"]);
    expect(inputs.at(-1)).toBe("\x03");
    service.control(sam, "spc_vm", t.terminalId, true, "per_priya");
    service.input(priya, "spc_vm", t.terminalId, { data: "ok" });
    await tick();
    expect(inputs.at(-1)).toBe("ok");
    await service.stopAll();
  });

  it("never exposes person-controlled output through agent cursors or snapshots", async () => {
    const { service, procs, inputs } = jobSetup();
    const t = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 });
    await service.handToPerson(agentSam, "spc_vm", t.terminalId, "Enter password", 0);
    service.input(sam, "spc_vm", t.terminalId, { data: "fictional-password\r" });
    procs[0]?.write("fictional-password\r\n");
    await settled();
    const hidden = await service.read(agentSam, "spc_vm", {
      sessionId: t.terminalId,
      snapshot: true,
      timeoutMs: 0,
    });
    expect(hidden.output).not.toContain("fictional-password");
    expect(inputs).toContain("fictional-password\r");
    service.control(sam, "spc_vm", t.terminalId, false);
    const after = await service.read(agentSam, "spc_vm", {
      sessionId: t.terminalId,
      since: 0,
      snapshot: true,
      timeoutMs: 0,
    });
    expect(after.output).not.toContain("fictional-password");
    procs[0]?.write("continued\r\n");
    expect(
      (
        await service.read(agentSam, "spc_vm", {
          sessionId: t.terminalId,
          waitFor: "continued",
          timeoutMs: 1000,
        })
      ).matched,
    ).toBe(true);
    await service.stopAll();
  });

  it("supports regex waits, timeout and incremental reads", async () => {
    const { service, procs } = jobSetup();
    const t = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 });
    procs[0]?.write("port: 4321\r\n");
    const first = await service.read(agentSam, "spc_vm", {
      sessionId: t.terminalId,
      waitFor: "port: [0-9]+",
      regex: true,
      timeoutMs: 1000,
    });
    expect(first.matched).toBe(true);
    const next = await service.read(agentSam, "spc_vm", { sessionId: t.terminalId, timeoutMs: 0 });
    expect(next.output).toBe("");
    const timed = await service.read(agentSam, "spc_vm", {
      sessionId: t.terminalId,
      waitFor: "absent",
      timeoutMs: 30,
    });
    expect(timed.timedOut).toBe(true);
    await expect(
      service.read(agentSam, "spc_vm", { sessionId: t.terminalId, waitFor: "[", regex: true, timeoutMs: 0 }),
    ).rejects.toThrow(/regular expression/);
    await service.stopAll();
  });

  it("collapses redrawing progress bars and caps large reads", async () => {
    const { service, procs } = jobSetup();
    const t = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 });
    procs[0]?.write("progress 10%\rprogress 90%\r\n");
    await settled();
    const progress = await service.read(agentSam, "spc_vm", { sessionId: t.terminalId, timeoutMs: 0 });
    expect(progress.output).toBe("progress 90%");
    procs[0]?.write(("a".repeat(79) + "\r\n").repeat(2200));
    await settled();
    const large = await service.read(agentSam, "spc_vm", { sessionId: t.terminalId, since: 0, timeoutMs: 0 });
    expect(large.truncated).toBe(true);
    expect(large.output.length).toBeLessThan(32850);
    expect(large.output).toContain("truncated");
    await service.stopAll();
  });

  it("reserves capacity before async launches and refuses archived jobs", async () => {
    const { service } = jobSetup();
    const results = await Promise.allSettled(
      Array.from({ length: 9 }, () => service.open(agentSam, "spc_vm", { cols: 80, rows: 24 })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    await service.stopAll();
    const archived = jobSetup({ job: () => ({ ...job, archivedAt: "2026-01-01" }) });
    await expect(archived.service.open(agentSam, "spc_vm", { cols: 80, rows: 24 })).rejects.toThrow(/active/);
  });
});

it("resumes a handoff when the person gives control back and cancels its request", async () => {
  let signal: AbortSignal | undefined;
  const { service } = jobSetup({
    handoff: async (_space, _job, _terminal, _reason, abort) => {
      signal = abort;
      await new Promise<void>((resolve) => abort.addEventListener("abort", () => resolve(), { once: true }));
      return "cancelled";
    },
  });
  const t = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 });
  const pending = service.handToPerson(agentSam, "spc_vm", t.terminalId, "Enter 2FA");
  expect(service.list(sam, "spc_vm")[0]?.waiting).toBe("Enter 2FA");
  service.control(sam, "spc_vm", t.terminalId, false);
  expect(await pending).toEqual({ finished: true, outcome: "finished" });
  expect(signal?.aborted).toBe(true);
  expect(service.list(sam, "spc_vm")[0]?.controller).toBeNull();
  await service.send(agentSam, "spc_vm", t.terminalId, "continue");
  await service.stopAll();
});

it("gives the terminal back when the person presses I'm done in the request panel", async () => {
  let answer: (a: "finished" | "declined" | "cancelled") => void = () => {};
  let asked = 0;
  const { service } = jobSetup({
    handoff: () => {
      asked++;
      return new Promise((resolve) => {
        answer = resolve;
      });
    },
  });
  const t = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 });
  // A slow person: the call answers "still waiting" instead of outlasting the harness's tool timeout.
  expect(await service.handToPerson(agentSam, "spc_vm", t.terminalId, "Enter 2FA", 10)).toEqual({
    finished: false,
  });
  expect(service.list(sam, "spc_vm")[0]?.controller).toBe(sam.personId);
  // Calling again waits on the same handoff; the person isn't asked twice.
  const again = service.handToPerson(agentSam, "spc_vm", t.terminalId, "Enter 2FA", 5000);
  const read = service.read(agentSam, "spc_vm", { sessionId: t.terminalId, timeoutMs: 5000 });
  answer("finished");
  expect(await again).toEqual({ finished: true, outcome: "finished" });
  expect(asked).toBe(1);
  expect(service.list(sam, "spc_vm")[0]?.controller).toBeNull();
  expect(service.list(sam, "spc_vm")[0]?.waiting).toBeUndefined();
  // A read that waited while the output was hidden carries on once the terminal is back.
  expect((await read).hidden).toBe(false);
  await service.send(agentSam, "spc_vm", t.terminalId, "continue");
  await service.stopAll();
});

it("keeps waiting in the terminal when the request panel's question is withdrawn", async () => {
  const { service } = jobSetup({ handoff: async () => "cancelled" });
  const t = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 });
  expect(await service.handToPerson(agentSam, "spc_vm", t.terminalId, "Enter 2FA", 10)).toEqual({
    finished: false,
  });
  expect(service.list(sam, "spc_vm")[0]?.waiting).toBe("Enter 2FA");
  await expect(service.send(agentSam, "spc_vm", t.terminalId, "x")).rejects.toThrow(/person controls/);
  const waiting = service.handToPerson(agentSam, "spc_vm", t.terminalId, "Enter 2FA", 5000);
  service.control(sam, "spc_vm", t.terminalId, false);
  expect(await waiting).toEqual({ finished: true, outcome: "finished" });
  await service.stopAll();
});

it("reads a TUI's active screen after resize and reattaches viewers to it", async () => {
  const { service, procs, resizes } = jobSetup();
  const t = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 });
  service.input(sam, "spc_vm", t.terminalId, { resize: { cols: 40, rows: 10 } });
  procs[0]?.write("old scrollback\r\n\x1b[?1049h\x1b[2J\x1b[Heditor 界 🎉\r\nsecond row");
  await settled();
  const snapshot = await service.read(agentSam, "spc_vm", {
    sessionId: t.terminalId,
    snapshot: true,
    timeoutMs: 0,
  });
  expect(snapshot.output).toContain("editor 界 🎉");
  expect(snapshot.output).not.toContain("old scrollback");
  expect(resizes.sent).toContainEqual([40, 10]);
  await service.stopAll();
});

it("never starts a process or writes input after a rejected approval", async () => {
  let allow = false;
  const { service, procs, inputs } = jobSetup({
    approve: async () => {
      if (!allow) throw new Error("Not approved");
    },
  });
  await expect(service.open(agentSam, "spc_vm", { cols: 80, rows: 24 })).rejects.toThrow("Not approved");
  expect(procs).toHaveLength(0);
  allow = true;
  const t = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 });
  allow = false;
  await expect(service.send(agentSam, "spc_vm", t.terminalId, "dangerous")).rejects.toThrow("Not approved");
  expect(inputs).toEqual([]);
  await service.stopAll();
});

it("uses the PTY's process job ID for file-secret lifetime while retaining terminal identity", async () => {
  const delivered: { terminalId: string; processJobId: string }[] = [];
  const { service, started } = setup(
    (o) => {
      delivered.push(o);
      return {};
    },
    { deps: { job: () => job } },
  );
  const t = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 });
  expect(delivered[0]?.terminalId).toBe(t.terminalId);
  expect(delivered[0]?.processJobId).toBe(started[0]?.jobId);
  expect(delivered[0]?.processJobId).toBe("job_build");
  await service.stopAll();
});

it("lets only space admins control a space-owned automation terminal", async () => {
  const { service, inputs } = jobSetup({
    job: () => ({ ...job, ownerId: "space" }),
    mayControl: (principal) => principal.personId === sam.personId,
  });
  const t = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 });
  await service.handToPerson(agentSam, "spc_vm", t.terminalId, "Enter 2FA", 0);
  expect(() => service.input(priya, "spc_vm", t.terminalId, { data: "no" })).toThrow(/read-only/);
  service.input(sam, "spc_vm", t.terminalId, { data: "yes" });
  service.control(sam, "spc_vm", t.terminalId, false);
  await tick();
  expect(inputs).toEqual(["yes"]);
  await service.stopAll();
});

it("can restart a terminal when the job is already at its session limit", async () => {
  const { service } = jobSetup();
  const sessions = [];
  for (let i = 0; i < 5; i++) sessions.push(await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 }));
  const restarted = await service.restart(sam, "spc_vm", sessions[0]?.terminalId ?? "");
  expect(restarted.terminalId).not.toBe(sessions[0]?.terminalId);
  expect(service.list(agentSam, "spc_vm").filter((s) => s.running)).toHaveLength(5);
  await service.stopAll();
});

it("rejects old and new job tokens after a takeover, and hides moved sessions", async () => {
  let current: Job | undefined = job;
  const { service } = jobSetup({
    job: () => {
      if (!current) throw new Error("Job moved");
      return current;
    },
  });
  const t = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 });
  current = { ...job, ownerId: "per_priya" };
  await expect(service.send(agentSam, "spc_vm", t.terminalId, "env")).rejects.toThrow(/isn't yours/);
  await expect(
    service.read({ ...agentSam, personId: "per_priya" }, "spc_vm", { sessionId: t.terminalId, timeoutMs: 0 }),
  ).rejects.toThrow(/isn't yours/);
  expect(service.list({ ...agentSam, personId: "per_priya" }, "spc_vm")).toEqual([]);
  current = undefined;
  expect(service.list(sam, "spc_vm")).toEqual([]);
  await service.stopAll();
});

it("kills a terminal that loses its owner during launch", async () => {
  let current = job;
  const { service, procs } = setup(
    () => {
      current = { ...job, ownerId: "per_priya" };
      return {};
    },
    { deps: { job: () => current } },
  );
  await expect(service.open(agentSam, "spc_vm", { cols: 80, rows: 24 })).rejects.toThrow(/changed owner/);
  expect(await procs[0]?.proc.exited).toMatchObject({ code: 129 });
  expect(service.list(sam, "spc_vm")).toEqual([]);
});

it("reaps orphaned PTYs before new launches, preserving managed sessions on reconnect", async () => {
  const signals: string[] = [];
  const { service, procs } = jobSetup();
  const t = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 });
  service.closeSpace("spc_vm");
  await service.recoverSpace("spc_vm");
  expect(service.list(agentSam, "spc_vm")[0]?.running).toBe(true);
  await service.stopAll();
  const orphanAgent = {
    listProcesses: async () => [
      { procId: "old-terminal", label: "terminal", pty: true },
      { procId: "other-process", label: "harness", pty: false },
    ],
    signal: async (id: string) => {
      signals.push(id);
    },
  } as unknown as GuestAgentClient;
  const fresh = jobSetup({ agent: () => orphanAgent });
  await Promise.all([fresh.service.recoverSpace("spc_vm"), fresh.service.recoverSpace("spc_vm")]);
  expect(signals).toEqual(["old-terminal"]);
  expect(procs).toHaveLength(1);
  expect(t.terminalId).toBeTruthy();
});

describe("stopping and ending job terminals (ticket #204)", () => {
  it("answers a stop once the process is gone, and tells the sidebar right away", async () => {
    const changes: string[] = [];
    const { service } = jobSetup({ changed: (spaceId) => changes.push(spaceId) });
    const t = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24, command: "npm run dev" });
    await new Promise((r) => setTimeout(r, 150));
    expect(changes).toEqual(["spc_vm"]);
    await service.close(agentSam, "spc_vm", t.terminalId);
    // The stop's answer comes after the end: the next look already shows it exited, and the sidebar heard.
    expect(service.list(agentSam, "spc_vm")[0]).toMatchObject({ running: false, exitCode: 129 });
    expect(changes).toEqual(["spc_vm", "spc_vm"]);
  });

  it("escalates to SIGKILL for a process that ignores the hangup, and still answers once it ended", async () => {
    const sent: string[] = [];
    const { service, procs } = jobSetup();
    const deps = (service as unknown as { d: TerminalDeps }).d;
    const ignoring = {
      ...(deps.agent("spc_vm") as GuestAgentClient),
      signal: async (procId: string, signal: string) => {
        sent.push(signal);
        if (signal === "SIGHUP") {
          deps.agent = () => {
            throw new Error("The space lookup has shut down");
          };
        }
        if (signal === "SIGKILL") procs.find((p) => p.proc.procId === procId)?.end(137);
      },
    } as GuestAgentClient;
    deps.agent = () => ignoring;
    const t = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24, command: "sleep 600" });
    await service.close(agentSam, "spc_vm", t.terminalId);
    expect(sent).toEqual(["SIGHUP", "SIGKILL"]);
    expect(service.list(agentSam, "spc_vm")[0]).toMatchObject({ running: false, exitCode: 137 });
  });

  it("tells the sidebar as soon as a job's process exits by itself, and not for personal shells", async () => {
    const changes: string[] = [];
    const { service, procs } = jobSetup({ changed: (spaceId) => changes.push(spaceId) });
    await service.open(sam, "spc_vm", { cols: 80, rows: 24 });
    await service.open(agentSam, "spc_vm", { cols: 80, rows: 24, command: "npm test" });
    await new Promise((r) => setTimeout(r, 150));
    changes.length = 0;
    procs[1]?.end(1);
    await settled();
    expect(changes).toEqual(["spc_vm"]);
    expect(service.list(agentSam, "spc_vm")[0]).toMatchObject({ running: false, exitCode: 1 });
    changes.length = 0;
    procs[0]?.end(0);
    await settled();
    expect(changes).toEqual([]);
  });
});

describe("when the job is done (ticket #228)", () => {
  it("lists the job's running terminals with what keeps each from closing", async () => {
    const { service, procs } = jobSetup();
    const quiet = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24, command: "tail -f log" });
    const seen = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24, command: "npm run dev" });
    const asking = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24, command: "npx create-app" });
    await service.open(sam, "spc_vm", { cols: 80, rows: 24 });
    const detach = service.attach(sam, "spc_vm", seen.terminalId, () => {});
    procs[2]?.write("Project name? ");
    await new Promise((r) => setTimeout(r, 900));

    const later = Date.now() + 90_000;
    const listed = service.jobTerminals("spc_vm", "job_build", later);
    // A personal shell is never the job's.
    expect(listed.map((t) => t.terminalId)).toEqual([quiet.terminalId, seen.terminalId, asking.terminalId]);
    expect(listed[0]).toMatchObject({ watched: false, personHas: false, waiting: false });
    expect(listed[0]?.quietMs).toBeGreaterThanOrEqual(89_000);
    expect(listed[1]).toMatchObject({ watched: true });
    expect(listed[2]).toMatchObject({ waiting: true });
    // A waiting agent read is not a viewer.
    const reading = service.read(agentSam, "spc_vm", {
      sessionId: quiet.terminalId,
      waitFor: "never",
      timeoutMs: 200,
    });
    expect(service.jobTerminals("spc_vm", "job_build")[0]?.watched).toBe(false);
    await reading;
    detach();
    detach();
    expect(service.jobTerminals("spc_vm", "job_build")[1]?.watched).toBe(false);
    await service.stopAll();
  });

  it("stops a job's terminal with the reason in activity, but never one a person controls or a handoff waits on", async () => {
    const activity: [string, string | undefined][] = [];
    const { service } = jobSetup({
      activity: (_space, _job, action, _id, reason) => activity.push([action, reason]),
    });
    const idle = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 });
    const held = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 });
    const handoff = await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 });
    service.control(sam, "spc_vm", held.terminalId, true);
    void service.handToPerson(agentSam, "spc_vm", handoff.terminalId, "Enter the 2FA code").catch(() => {});

    expect(service.jobTerminals("spc_vm", "job_build").map((t) => [t.terminalId, t.personHas])).toEqual([
      [idle.terminalId, false],
      [held.terminalId, true],
      [handoff.terminalId, true],
    ]);
    expect(await service.stopForJob("spc_vm", "job_build", held.terminalId, "idle-after-turn")).toBe(false);
    expect(await service.stopForJob("spc_vm", "job_build", handoff.terminalId, "person")).toBe(false);
    expect(await service.stopForJob("spc_vm", "job_other", idle.terminalId, "person")).toBe(false);
    expect(await service.stopForJob("spc_vm", "job_build", idle.terminalId, "idle-after-turn")).toBe(true);
    expect(service.jobTerminals("spc_vm", "job_build").map((t) => t.terminalId)).toEqual([
      held.terminalId,
      handoff.terminalId,
    ]);
    expect(activity.filter(([a]) => a === "terminal.stopped")).toEqual([
      ["terminal.stopped", "idle-after-turn"],
    ]);

    await service.close(
      agentSam,
      "spc_vm",
      (await service.open(agentSam, "spc_vm", { cols: 80, rows: 24 })).terminalId,
    );
    expect(activity.at(-1)).toEqual(["terminal.stopped", "agent"]);
    await service.closeJob("spc_vm", "job_build");
    await new Promise((r) => setTimeout(r, 20));
    expect(activity.filter(([a, r]) => a === "terminal.stopped" && r === "job-archived")).toHaveLength(2);
  });
});
