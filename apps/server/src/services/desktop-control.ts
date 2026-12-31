import { randomUUID } from "node:crypto";
import { ApiError, permissionModeOf, serviceTools } from "@turnpanel/api";
import type { ProcessLauncher } from "../harnesses/types.js";
import type { JobService } from "../jobs/job-service.js";
import type { ToolRegistry } from "../registry/registry.js";
import { DesktopVideo } from "./desktop-video.js";
import { type DesktopPort, desktopView } from "./desktop-view.js";
import type { ServiceSupervisor } from "./supervisor.js";

interface Lease {
  personId: string;
  jobId: string;
  turn: string;
  started: string;
  abort: AbortController;
  busy: boolean;
  controlling?: boolean;
  frame?: string;
  state?: unknown;
}
type Deps = {
  jobs: (id: string) => Pick<JobService, "get" | "activeTurnId" | "ask" | "hasDesktopGrant" | "grantDesktop">;
  services: (id: string) => Pick<ServiceSupervisor, "list">;
  launcher: (id: string) => ProcessLauncher;
  container: (id: string) => boolean;
  home: (id: string, user: string) => string;
};

async function step(
  launcher: ProcessLauncher,
  user: string,
  root: string,
  jobId: string,
  lease: Lease,
  input: serviceTools.DesktopStep,
) {
  const proc = await launcher.start({
    user,
    argv: [`${root}/turnpanel-desktop`, "exec", "python3", "-I", "-B", `${root}/step.py`],
    env: {},
    cwd: "/work",
    label: "Desktop step",
    jobId,
    killGroupOnExit: true,
  });
  const kill = () => void proc.signal("SIGKILL").catch(() => {});
  const signal = lease.abort.signal;
  const timer = setTimeout(kill, 15000);
  signal.addEventListener("abort", kill, { once: true });
  try {
    if (signal.aborted) throw new ApiError("conflict", "Desktop control ended.");
    const stdout = async () => {
      let size = 0;
      const parts: Uint8Array[] = [];
      for await (const bytes of proc.stdout) {
        size += bytes.length;
        if (size > 3_000_000) throw new ApiError("unavailable", "Desktop frame too large.");
        parts.push(bytes);
      }
      return Buffer.concat(parts).toString("utf8");
    };
    const drain = async () => {
      for await (const _ of proc.stderr) {
      }
    };
    const [text, exit] = await Promise.all([
      stdout(),
      proc.exited,
      drain(),
      proc.write(`${JSON.stringify({ ...input, previous: lease.state })}\n`),
    ]);
    if (exit.code !== 0 || signal.aborted)
      throw new ApiError(
        "unavailable",
        "Desktop stopped. Check the desktop service and run Prepare desktop in Runtime to update its files.",
      );
    const { state, error, ...observation } = JSON.parse(text);
    if (error) throw new ApiError("conflict", String(error).slice(0, 200));
    const result = serviceTools.desktopStep.output.parse({
      ...observation,
      status: "observed",
      frame: randomUUID(),
    });
    lease.frame = result.frame;
    lease.state = state;
    return result;
  } catch (error) {
    kill();
    if (error instanceof ApiError) throw error;
    throw new ApiError("unavailable", "Could not read the desktop. Observe before retrying.");
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", kill);
  }
}

export function registerDesktopControl(registry: ToolRegistry, deps: Deps) {
  const video = new DesktopVideo();
  const viewers = new Set<string>();
  function session(space: string, personId: string) {
    if (!deps.container(space))
      throw new ApiError("unavailable", "Desktop requires a running container space.");
    const service = deps
      .services(space)
      .list()
      .find(
        (s) =>
          s.authorization.state === "member" &&
          s.authorization.personId === personId &&
          s.name === `desktop-${s.runAs}`,
      );
    if (!service?.startedAt || service.status !== "running" || service.health !== "healthy")
      throw new ApiError(
        "unavailable",
        "Prepare and authorize the desktop in Runtime, then check service health.",
      );
    const root = `${deps.home(space, service.user)}/.local/share/turnpanel/desktop`;
    if (JSON.stringify(service.definition.command) !== JSON.stringify([`${root}/turnpanel-desktop`, "run"]))
      throw new ApiError("conflict", "Review the desktop service command.");
    return { serviceId: service.id, started: `${service.id}/${service.startedAt}`, user: service.user, root };
  }
  const leases = new Map<string, Lease>();
  const watchers = new Map<string, Set<(jobId: string | null) => void>>();
  const watch = (space: string, person: string, send: (jobId: string | null) => void) => {
    const key = `${space}/${person}`;
    const group = watchers.get(key) ?? new Set();
    const lease = leases.get(space);
    send(lease?.controlling && lease.personId === person ? lease.jobId : null);
    group.add(send);
    watchers.set(key, group);
    return () => {
      group.delete(send);
      if (!group.size) watchers.delete(key);
    };
  };
  const notify = (space: string, lease: Lease, jobId: string | null) => {
    for (const send of watchers.get(`${space}/${lease.personId}`) ?? []) send(jobId);
  };
  const release = (key: string, l: Lease) => {
    if (leases.get(key) === l) {
      leases.delete(key);
      if (l.controlling) notify(key, l, null);
    }
    l.abort.abort();
  };
  registry.implement(
    serviceTools.desktopStep,
    async (input, ctx) => {
      const { jobId, personId, caller } = ctx.principal;
      const space = ctx.spaceId;
      if (caller !== "job" || !jobId || !personId || !space || !deps.container(space))
        throw new ApiError("forbidden", "Use a running job in the desktop container.");
      const key = space;
      if (viewers.has(`${space}/${personId}`))
        throw new ApiError("conflict", "The person has control of the desktop.");
      const jobs = deps.jobs(space);
      const check = () => {
        const job = jobs.get(jobId);
        const turn = jobs.activeTurnId(jobId);
        if (
          !turn ||
          job.archivedAt ||
          job.ownerId !== personId ||
          permissionModeOf(job.harness, job.permissionMode)?.level === "plan"
        )
          throw new ApiError("forbidden", "Desktop control requires an active owner job outside Plan mode.");
        return { turn, ...session(space, personId) };
      };
      const active = check();
      let lease = leases.get(key);
      // A different member has a different service. Only the holder's
      // session and turn can invalidate the space-wide automation lease.
      if (lease) {
        let stale = jobs.activeTurnId(lease.jobId) !== lease.turn;
        try {
          stale ||= session(space, lease.personId).started !== lease.started;
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          stale = true;
        }
        if (stale) {
          release(key, lease);
          lease = undefined;
        }
      }
      if (lease && (lease.personId !== personId || lease.jobId !== jobId || lease.busy))
        throw new ApiError("conflict", "The desktop is in use. Wait for the current job or step to finish.");
      if (input.action === "release") {
        if (lease) release(key, lease);
        return { status: "released" as const, windows: [], controls: [] };
      }
      if (input.action !== "observe" && (!lease?.frame || input.frame !== lease.frame))
        throw new ApiError("conflict", "Observe the desktop first. Each frame permits only one action.");
      const first = !lease;
      lease ??= {
        personId,
        jobId,
        turn: active.turn,
        started: active.started,
        abort: new AbortController(),
        busy: false,
      };
      leases.set(key, lease);
      lease.busy = true;
      delete lease.frame;
      try {
        const verify = () => {
          const next = check();
          if (next.turn !== active.turn || next.started !== active.started || lease?.abort.signal.aborted)
            throw new ApiError("conflict", "The job turn or desktop changed.");
        };
        if (first && !jobs.hasDesktopGrant(jobId, personId, active.serviceId)) {
          const answer = await jobs.ask(
            jobId,
            {
              server: "desktop",
              mode: "form",
              title: "Allow desktop control?",
              message:
                "This job can see and control your container desktop. Screenshots and window text go to this job’s current model provider and may appear in its history. Close sensitive windows first. Allowing this job includes future turns.",
              requestedSchema: {
                type: "object",
                properties: {
                  allow: { type: "boolean", title: "Share the desktop" },
                  rememberForJob: { type: "boolean", title: "Allow for this job" },
                },
                required: ["allow"],
              },
            },
            lease.abort.signal,
          );
          if (answer.action !== "accept" || answer.content?.allow !== true)
            throw new ApiError("forbidden", "Desktop access was not granted.");
          if (answer.content.rememberForJob === true) {
            verify();
            jobs.grantDesktop(jobId, personId, active.serviceId);
          }
        }
        verify();
        const result = await step(deps.launcher(space), active.user, active.root, jobId, lease, input);
        verify();
        // A pending consent reserves the lease but does not start a preview.
        if (!lease.controlling) {
          lease.controlling = true;
          notify(space, lease, jobId);
        }
        return result;
      } catch (error) {
        if (first || lease.abort.signal.aborted) release(key, lease);
        throw error;
      } finally {
        lease.busy = false;
      }
    },
    { listedWhen: (p) => p.caller === "job" },
  );
  const attach: DesktopPort = (space, person, viewer) => {
    const key = `${space}/${person}`;
    const current = () => session(space, person);
    current();
    return desktopView(deps.launcher(space), current, viewer, video, key, {
      take() {
        if (viewers.has(key)) return false;
        const active = leases.get(space);
        if (active?.personId === person) release(space, active);
        viewers.add(key);
        return true;
      },
      release() {
        viewers.delete(key);
      },
    });
  };
  const end = (jobId: string) => {
    for (const [key, lease] of leases) if (lease.jobId === jobId) release(key, lease);
  };
  return Object.assign(end, { attach, watch });
}
