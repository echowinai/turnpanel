import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeLauncher, type FakeProcess } from "../automations/test-kit.js";
import type { HarnessProcess } from "../harnesses/types.js";
import { Database } from "../storage/database.js";
import { type HealthProbe, type ServiceNotice, ServiceSupervisor } from "./supervisor.js";

/** Time the test moves by hand: `advance` runs what falls due, in order. */
class Timers {
  now = Date.parse("2026-11-20T10:00:00Z");
  private queue: { at: number; fn: () => void; id: number }[] = [];
  private next = 0;
  after = (ms: number, fn: () => void) => {
    const id = this.next++;
    this.queue.push({ at: this.now + ms, fn, id });
    return () => {
      this.queue = this.queue.filter((q) => q.id !== id);
    };
  };
  async advance(ms: number): Promise<void> {
    const end = this.now + ms;
    for (;;) {
      await settle();
      this.queue.sort((a, b) => a.at - b.at || a.id - b.id);
      const due = this.queue[0];
      if (!due || due.at > end) break;
      this.queue.shift();
      this.now = due.at;
      due.fn();
    }
    this.now = end;
    await settle();
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

const SAM = { type: "job" as const, id: "job_sam", personId: "usr_sam" };

interface Kit {
  sup: ServiceSupervisor;
  launcher: FakeLauncher;
  timers: Timers;
  notices: ServiceNotice[];
  published: unknown[];
  survivors: { procId: string; label: string; pid: number; startedAt: string; proc: FakeProcess }[];
  setOnline(v: boolean): void;
  setMembership(v: boolean): void;
  probeResult: { ok: boolean };
  db: Database;
  dir: string;
  remake(): ServiceSupervisor;
}

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) {
    for (const p of k.launcher.processes) p.exit(0);
    k.db.close();
    rmSync(k.dir, { recursive: true, force: true });
  }
  kits = [];
});

function kit(opts: { host?: boolean } = {}): Kit {
  const launcher = new FakeLauncher();
  const timers = new Timers();
  const db = Database.openMemory("space");
  const dir = mkdtempSync(join(tmpdir(), "tp-services-"));
  const notices: ServiceNotice[] = [];
  const published: unknown[] = [];
  let online = true;
  let membership = true;
  const probeResult = { ok: true };
  const survivors: Kit["survivors"] = [];
  const probe: HealthProbe = async () => probeResult.ok;
  const make = () =>
    new ServiceSupervisor({
      spaceId: "spc_alpha",
      db,
      hub: { publish: (_t, e) => published.push(e) },
      processes: () => ({
        start: (o) => launcher.start({ ...o, jobId: o.key }),
        ...(opts.host
          ? {}
          : {
              running: async () => survivors.filter((s) => !s.proc.signals.includes("SIGKILL")),
              attach: async (procId: string): Promise<HarnessProcess> => {
                const s = survivors.find((x) => x.procId === procId);
                if (!s) throw new Error("gone");
                return s.proc;
              },
            }),
      }),
      online: () => online,
      mayActAs: () => membership,
      prepare: async () => ({
        env: { DB_PASSWORD: "hunter2-secret", PLAIN: "plain" },
        redact: [{ name: "DB_PASSWORD", value: "hunter2-secret" }],
      }),
      apiEnv: (_serviceId, launchId) => ({
        TURNPANEL_URL: "http://turnpanel.internal",
        TURNPANEL_TOKEN: `test-service-token-${launchId}`,
      }),
      linuxUser: (r) => (r === "space" ? "space-runner" : `m-${r}`),
      defaultCwd: "/work",
      logDir: dir,
      probe,
      notify: (n) => notices.push(n),
      clock: () => new Date(timers.now),
      after: timers.after,
    });
  const k: Kit = {
    sup: make(),
    launcher,
    timers,
    notices,
    published,
    survivors,
    setOnline: (v) => {
      online = v;
    },
    setMembership: (v) => {
      membership = v;
    },
    probeResult,
    db,
    dir,
    remake: () => {
      k.sup = make();
      return k.sup;
    },
  };
  kits.push(k);
  return k;
}

/** `${NAME}` written as a service would write it. */
const ref = (name: string) => `$${"{"}${name}}`;

const WEB = { name: "web", command: "node server.js", runAs: "sam" };

describe("services", () => {
  it("starts a new service at once, as its user, with the space's variables filled in", async () => {
    const k = kit();
    const view = await k.sup.create(
      { ...WEB, env: { PASSWORD: ref("DB_PASSWORD"), LIT: `$${ref("HOME")}` } },
      SAM,
      {
        start: true,
      },
    );
    expect(view.status).toBe("running");
    const p = k.launcher.last;
    expect(p.argv).toEqual(["/bin/sh", "-c", "node server.js"]);
    expect(p.user).toBe("m-sam");
    expect(p.cwd).toBe("/work");
    expect(p.env).toMatchObject({ PASSWORD: "hunter2-secret", LIT: ref("HOME"), TURNPANEL_SERVICE: "web" });
    expect(view.createdBy).toMatchObject({ type: "job", id: "job_sam", personId: "usr_sam" });
  });

  it("keeps consent across restarts and stops if the member loses access", async () => {
    const k = kit();
    const draft = await k.sup.create(WEB, SAM, { start: true, needsConsent: true });
    expect(k.launcher.processes).toHaveLength(0);
    await k.sup.consent(draft.id, "usr_sam", "sam", true, draft.authorization.revision);
    const launchId = () => k.launcher.last.env.TURNPANEL_TOKEN?.slice("test-service-token-".length) ?? "";
    const first = launchId();
    expect(k.sup.apiLaunchIdentity(draft.id, first)).toBe("usr_sam");
    await k.sup.restart(draft.id);
    const second = launchId();
    expect(k.sup.apiLaunchIdentity(draft.id, first)).toBe(false);
    expect(k.sup.apiLaunchIdentity(draft.id, second)).toBe("usr_sam");
    k.setMembership(false);
    expect(k.sup.apiLaunchIdentity(draft.id, second)).toBe(false);
    await k.timers.advance(30_000);
    expect(k.sup.get(draft.id)).toMatchObject({ status: "stopped", authorization: { state: "pending" } });
  });

  it("keeps output as log lines with secret values hidden", async () => {
    const k = kit();
    await k.sup.create(WEB, SAM, { start: true });
    k.launcher.last.print("listening on 3000\npassword is hunter2-secret\n");
    k.launcher.last.print("partial ", "stderr");
    k.launcher.last.print("line\n", "stderr");
    await settle();
    const { lines } = k.sup.tail("web", 10);
    const texts = lines.map((l) => `${l.stream}:${l.text}`);
    expect(texts).toContain("stdout:listening on 3000");
    expect(texts).toContain("stderr:partial line");
    expect(texts.join("\n")).not.toContain("hunter2-secret");
    expect(texts.some((t) => t.startsWith("system:Started"))).toBe(true);
    await k.timers.advance(500);
    expect(k.published).toContainEqual(
      expect.objectContaining({ type: "service.log", serviceId: expect.any(String) }),
    );
  });

  it("restarts after a crash with doubling backoff, then gives up and tells its creator", async () => {
    const k = kit();
    await k.sup.create({ ...WEB, restart: { maxRetries: 2, backoffSeconds: 2 } }, SAM, { start: true });
    k.launcher.last.exit(1);
    await settle();
    let v = k.sup.get("web");
    expect(v).toMatchObject({ status: "restarting", restartCount: 1, retriesInARow: 1, lastExitCode: 1 });
    await k.timers.advance(1999);
    expect(k.launcher.processes).toHaveLength(1);
    await k.timers.advance(1);
    expect(k.launcher.processes).toHaveLength(2);
    expect(k.sup.get("web").status).toBe("running");

    k.launcher.last.exit(2);
    await settle();
    await k.timers.advance(3999);
    expect(k.launcher.processes).toHaveLength(2);
    await k.timers.advance(1);
    expect(k.launcher.processes).toHaveLength(3);

    k.launcher.last.exit(3);
    await settle();
    v = k.sup.get("web");
    expect(v.status).toBe("failed");
    expect(v.statusReason).toContain("stopped restarting");
    expect(k.notices).toEqual([expect.objectContaining({ to: ["usr_sam"], title: "Service web stopped" })]);
    await k.timers.advance(600_000);
    expect(k.launcher.processes).toHaveLength(3);
  });

  it("follows on_failure, always and never", async () => {
    const k = kit();
    await k.sup.create({ ...WEB, name: "once" }, SAM, { start: true });
    k.launcher.last.exit(0);
    await settle();
    expect(k.sup.get("once").status).toBe("stopped");

    await k.sup.create({ ...WEB, name: "always", restart: { policy: "always" } }, SAM, { start: true });
    k.launcher.last.exit(0);
    await settle();
    expect(k.sup.get("always").status).toBe("restarting");

    await k.sup.create({ ...WEB, name: "never", restart: { policy: "never" } }, SAM, { start: true });
    k.launcher.last.exit(9);
    await settle();
    expect(k.sup.get("never")).toMatchObject({ status: "failed", lastExitCode: 9 });
    expect(k.notices.at(-1)?.title).toBe("Service never stopped");
  });

  it("counts retries from zero again after a run that stayed up", async () => {
    const k = kit();
    await k.sup.create({ ...WEB, restart: { maxRetries: 1, resetAfterSeconds: 60 } }, SAM, { start: true });
    k.launcher.last.exit(1);
    await k.timers.advance(2000);
    expect(k.launcher.processes).toHaveLength(2);
    await k.timers.advance(120_000);
    k.launcher.last.exit(1);
    await settle();
    expect(k.sup.get("web")).toMatchObject({ status: "restarting", retriesInARow: 1, restartCount: 2 });
  });

  it("stops the whole tree with its stop signal, and SIGKILL after the timeout", async () => {
    const k = kit();
    await k.sup.create({ ...WEB, stop: { signal: "SIGINT", timeoutSeconds: 5 } }, SAM, { start: true });
    const p = k.launcher.last;
    p.obeysTerm = false;
    const stopping = k.sup.stop("web");
    await settle();
    expect(p.signals).toEqual(["SIGINT"]);
    expect(k.sup.get("web").status).toBe("stopping");
    await k.timers.advance(5000);
    await stopping;
    expect(p.signals).toEqual(["SIGINT", "SIGKILL"]);
    expect(k.sup.get("web")).toMatchObject({ status: "stopped", desired: "stopped", pid: null });
    // A stop is no crash: nothing restarts it.
    await k.timers.advance(600_000);
    expect(k.launcher.processes).toHaveLength(1);
  });

  it("restarts on request and deletes with its logs", async () => {
    const k = kit();
    await k.sup.create(WEB, SAM, { start: true });
    await k.sup.restart("web");
    expect(k.launcher.processes).toHaveLength(2);
    expect(k.launcher.processes[0]?.signals).toEqual(["SIGTERM"]);
    expect(k.sup.get("web").status).toBe("running");
    await k.sup.delete("web");
    expect(k.launcher.last.signals).toEqual(["SIGTERM"]);
    expect(k.sup.list()).toEqual([]);
    expect(k.sup.logs.tail("x", 10).lines).toEqual([]);
  });

  it("applies changes, restarting only for ones the process needs", async () => {
    const k = kit();
    await k.sup.create(WEB, SAM, { start: true });
    let r = await k.sup.update("web", { description: "The site", restart: { maxRetries: 9 } }, SAM);
    expect(r.restarted).toBe(false);
    expect(r.service.definition.restart).toMatchObject({ maxRetries: 9, policy: "on_failure" });
    expect(k.launcher.processes).toHaveLength(1);
    r = await k.sup.update(
      "web",
      { command: ["node", "app.js"] },
      { type: "person", id: "usr_priya", personId: "usr_priya" },
    );
    expect(r.restarted).toBe(true);
    expect(k.launcher.last.argv).toEqual(["node", "app.js"]);
    expect(r.service.updatedBy).toMatchObject({ id: "usr_priya" });
  });

  it("refuses duplicate names, dependency loops and unknown variables", async () => {
    const k = kit();
    await k.sup.create({ ...WEB, name: "a", dependsOn: [] }, SAM, { start: false });
    await expect(k.sup.create({ ...WEB, name: "a" }, SAM, { start: false })).rejects.toMatchObject({
      code: "conflict",
    });
    await k.sup.create({ ...WEB, name: "b", dependsOn: ["a"] }, SAM, { start: false });
    await expect(k.sup.update("a", { dependsOn: ["b"] }, SAM)).rejects.toMatchObject({
      code: "invalid_input",
    });
    await k.sup.create({ ...WEB, name: "c", env: { X: ref("NOPE") } }, SAM, { start: true });
    expect(k.sup.get("c").status).toBe("restarting");
    expect(k.sup.tail("c", 5).lines.at(-1)?.text).toContain(ref("NOPE"));
    await expect(k.sup.delete("a")).rejects.toMatchObject({ code: "conflict" });
  });

  it("starts dependencies first and waits for them to be healthy", async () => {
    const k = kit();
    k.probeResult.ok = false;
    await k.sup.create(
      { ...WEB, name: "db", healthCheck: { type: "tcp", port: 5432, intervalSeconds: 2, startSeconds: 0 } },
      SAM,
      { start: false },
    );
    await k.sup.create({ ...WEB, name: "api", dependsOn: ["db"] }, SAM, { start: false });
    const starting = k.sup.start("api");
    await settle();
    expect(k.launcher.processes.map((p) => p.argv.at(-1))).toEqual(["node server.js"]);
    expect(k.sup.get("api").status).toBe("waiting");
    expect(k.sup.get("db").status).toBe("running");
    k.probeResult.ok = true;
    await k.timers.advance(2000);
    await starting;
    expect(k.launcher.processes).toHaveLength(2);
    expect(k.sup.get("api").status).toBe("running");
    expect(k.sup.get("db").health).toBe("healthy");
  });

  it("restarts a service whose health check keeps failing", async () => {
    const k = kit();
    await k.sup.create(
      {
        ...WEB,
        healthCheck: {
          type: "http",
          url: "http://127.0.0.1:3000/",
          intervalSeconds: 5,
          failures: 2,
          startSeconds: 1,
        },
      },
      SAM,
      { start: true },
    );
    k.probeResult.ok = false;
    await k.timers.advance(1000);
    expect(k.sup.get("web").health).toBe("unknown");
    await k.timers.advance(5000);
    expect(k.launcher.processes[0]?.signals).toEqual(["SIGTERM"]);
    expect(k.sup.get("web")).toMatchObject({ status: "restarting", restartCount: 1 });
    k.probeResult.ok = true;
    await k.timers.advance(2000);
    expect(k.launcher.processes).toHaveLength(2);
  });

  it("waits for the space, and after it stops starts again with it only when it starts on boot", async () => {
    const k = kit();
    k.setOnline(false);
    await k.sup.create(WEB, SAM, { start: true });
    expect(k.sup.get("web").status).toBe("waiting");
    k.setOnline(true);
    await k.sup.create({ ...WEB, name: "manual", startOnBoot: false }, SAM, { start: true });
    await k.sup.reconcile("boot");
    expect(k.launcher.processes).toHaveLength(2);

    // The VM restarts: what ran in it is gone.
    k.setOnline(false);
    for (const p of k.launcher.processes) p.exit(null, "connection_lost");
    k.sup.spaceStopped();
    await settle();
    expect(k.sup.get("web").status).toBe("waiting");
    expect(k.sup.get("manual").status).toBe("stopped");
    k.setOnline(true);
    await k.sup.reconcile("boot");
    await settle();
    expect(k.launcher.processes).toHaveLength(3);
    expect(k.launcher.last.env.TURNPANEL_SERVICE).toBe("web");
    expect(k.sup.get("manual").status).toBe("stopped");
  });

  it("keeps a stopped service stopped when the space starts again", async () => {
    const k = kit();
    await k.sup.create(WEB, SAM, { start: true });
    await k.sup.stop("web");
    await k.sup.reconcile("boot");
    expect(k.launcher.processes).toHaveLength(1);
    await k.sup.start("web");
    expect(k.launcher.processes).toHaveLength(2);
  });

  it("takes over what a VM kept running across a server restart, and ends what nobody wants", async () => {
    const k = kit();
    await k.sup.create(WEB, SAM, { start: true });
    await k.sup.create({ ...WEB, name: "off" }, SAM, { start: true });
    const [webProc, offProc] = k.launcher.processes as [FakeProcess, FakeProcess];
    const webId = k.sup.get("web").id;
    const offId = k.sup.get("off").id;
    const launchId = webProc.env.TURNPANEL_TOKEN?.slice("test-service-token-".length) ?? "";
    expect(k.sup.apiLaunchIdentity(webId, launchId)).toBeNull();
    await k.sup.stop("off");
    // The server stops without ending them, as it does for a VM.
    await k.sup.close({ stopProcesses: false });
    // `off` was stopped by hand but its process lingered (the server died before its stop finished).
    offProc.signals.length = 0;
    k.survivors.push(
      {
        procId: "p1",
        label: `service:${webId}:${launchId}`,
        pid: 41,
        startedAt: "2026-11-20T09:00:00Z",
        proc: webProc,
      },
      { procId: "p2", label: `service:${offId}`, pid: 42, startedAt: "2026-11-20T09:00:00Z", proc: offProc },
    );
    const sup = k.remake();
    await sup.reconcile("adopt");
    expect(k.launcher.processes).toHaveLength(2);
    expect(sup.get("web")).toMatchObject({ status: "running", pid: 41 });
    expect(offProc.signals).toEqual(["SIGKILL"]);
    expect(sup.apiLaunchIdentity(webId, launchId)).toBeNull();
    webProc.print(`still here\n${webProc.env.TURNPANEL_TOKEN}\n`);
    await settle();
    expect(sup.tail("web", 5).lines.map((l) => l.text)).toContain("still here");
    expect(JSON.stringify(sup.tail("web", 5))).not.toContain(webProc.env.TURNPANEL_TOKEN);
    webProc.exit(1);
    await settle();
    expect(sup.apiLaunchIdentity(webId, launchId)).toBe(false);
    expect(sup.get("web").status).toBe("restarting");
  });

  it("on the host, stops every service's tree when TurnPanel stops and starts boot services on the next start", async () => {
    const k = kit({ host: true });
    await k.sup.create(WEB, SAM, { start: true });
    await k.sup.create({ ...WEB, name: "manual", startOnBoot: false }, SAM, { start: true });
    await k.sup.close({ stopProcesses: true });
    expect(k.launcher.processes.map((p) => p.signals)).toEqual([["SIGTERM"], ["SIGTERM"]]);
    const sup = k.remake();
    await sup.reconcile("boot");
    expect(k.launcher.processes).toHaveLength(3);
    expect(sup.get("web").status).toBe("running");
    expect(sup.get("manual").status).toBe("stopped");
  });

  it("wraps the command in the limits it asks for", async () => {
    const k = kit();
    await k.sup.create({ ...WEB, command: ["redis-server"], limits: { memoryMiB: 256, nice: 5 } }, SAM, {
      start: true,
    });
    const argv = k.launcher.last.argv;
    expect(argv.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(argv[2]).toContain("ulimit -v 262144");
    expect(argv[2]).toContain('exec nice -n 5 "$@"');
    expect(argv.slice(3)).toEqual(["service", "redis-server"]);
  });
});
