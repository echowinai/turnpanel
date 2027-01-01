import { readFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { ApiError, type serviceTools } from "@turnpanel/api";
import type { HarnessProcess, ProcessLauncher } from "../harnesses/types.js";
import type { TokenIssuer } from "../identity/tokens.js";
import { SPACE_RUNNER_USER } from "../jobs/space-owner.js";
import type { NotificationService } from "../notifications/service.js";
import type { ToolRegistry } from "../registry/registry.js";
import { GuestLauncher } from "../runtime/guest-launcher.js";
import type { AsGuestUser } from "../runtime/guest-users.js";
import type { SpaceRuntime } from "../runtime/types.js";
import { desktopFonts } from "../services/desktop-fonts.js";
import { type HealthProbe, SERVICE_LABEL, ServiceSupervisor } from "../services/supervisor.js";
import { registerServiceTools } from "../services/tools.js";
import type { Database } from "../storage/database.js";
import type { Hub } from "../stream/hub.js";
import type { Layout } from "./layout.js";

type HealthCheck = serviceTools.ServiceHealthCheck;

export interface ServiceParts {
  /** One space's services on this node, supervised from the first time they are asked for. */
  forSpace(spaceId: string, mode?: "boot" | "adopt"): ServiceSupervisor;
  apiLaunchIdentity(spaceId: string, serviceId: string, launchId: string): string | null | false;
  /** Stops supervising one space's services (it is deleted or moving), ending them where they run on the host. */
  forget(spaceId: string): Promise<void>;
  /** Stops supervising every space: services on the host are stopped, a VM keeps its own for the next server. */
  stop(): Promise<void>;
}

/** Drains a process's output so the guest agent can drop it, and answers its exit, or null after `ms`. */
async function finish(proc: HarnessProcess, ms: number): Promise<{ code: number | null } | null> {
  const drain = async (s: AsyncIterable<Uint8Array>) => {
    try {
      for await (const _ of s);
    } catch {
      // Gone with the connection.
    }
  };
  void drain(proc.stdout);
  void drain(proc.stderr);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  const exit = await Promise.race([proc.exited, timeout]);
  clearTimeout(timer);
  if (exit === null) await proc.signal("SIGKILL").catch(() => {});
  return exit;
}

function tcpOnHost(port: number, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(ms, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** A shell line for a check that has to run inside the VM, where its addresses are. */
function shellCheck(check: HealthCheck, seconds: number): string {
  if (check.type === "command") return check.command ?? "false";
  if (check.type === "tcp") return `nc -z -w ${seconds} 127.0.0.1 ${check.port}`;
  // busybox wget is in every base image; curl where a space added it. A 4xx or 5xx fails both.
  return `if command -v wget >/dev/null 2>&1; then wget -q -T ${seconds} -O /dev/null "$1"; else curl -fsS -m ${seconds} -o /dev/null "$1"; fi`;
}

/** Services (services.md): supervisors per space, the space starting and stopping, and the `services.*` tools. */
export function composeServices(o: {
  isContainer?(id: string): boolean;

  director?: Pick<import("../director/service.js").DirectorService, "active" | "serviceReviewed">;
  registry: ToolRegistry;
  hub: Hub;
  layout: Layout;
  apiUrl(spaceId: string): string;
  mayActAs(spaceId: string, personId: string): boolean;
  tokens: Pick<TokenIssuer, "issueServiceToken">;
  runtime?: SpaceRuntime;
  /** No VM (Computer, a local space): services run on the host. */
  onHost(spaceId: string): boolean;
  /** Nothing may run in it (a closed host, an archived space, a space on another node). */
  closed(spaceId: string): boolean;
  space(spaceId: string): { db: Database };
  launcher(spaceId: string): ProcessLauncher;
  asUser(spaceId: string): AsGuestUser;
  shortIdOf(personId: string): string | undefined;
  personForRunAs(shortId: string): string | undefined;
  personName(personId: string): string | null;
  jobTitle(spaceId: string, jobId: string): string | null;
  /** The space's variables and secrets for a service process, delivered as a program run's are. */
  prepare(
    spaceId: string,
    o: { key: string; user: string },
  ): Promise<{ env: Record<string, string>; redact: { name: string; value: string }[] }>;
  redactions(spaceId: string): { name: string; value: string }[];
  notifications: NotificationService;
  log?(line: string): void;
}): ServiceParts {
  const supervisors = new Map<string, ServiceSupervisor>();
  const databases = new Map<string, Database>();

  const online = (spaceId: string) =>
    !o.closed(spaceId) && (o.onHost(spaceId) || o.runtime?.status(spaceId) === "running");

  const probeFor =
    (spaceId: string): HealthProbe =>
    async (check, as) => {
      const seconds = Math.max(1, Math.round(as.timeoutMs / 1000));
      if (o.onHost(spaceId)) {
        if (check.type === "tcp") return tcpOnHost(check.port ?? 0, as.timeoutMs);
        if (check.type === "http") {
          // A loopback address on this computer: no outside call.
          const res = await fetch(check.url ?? "", {
            signal: AbortSignal.timeout(as.timeoutMs),
            redirect: "manual",
          });
          await res.body?.cancel();
          return res.status < 400;
        }
      } else if (check.type === "tcp") {
        const agent = o.runtime?.agent(spaceId);
        if (agent?.probePort) return agent.probePort(check.port ?? 0);
      }
      const argv = ["/bin/sh", "-c", shellCheck(check, seconds), "health", ...(check.url ? [check.url] : [])];
      const proc = await o.launcher(spaceId).start({
        user: as.user,
        argv,
        cwd: as.cwd,
        env: as.env,
        label: "service health check",
      });
      const exit = await finish(proc, as.timeoutMs);
      return exit?.code === 0;
    };

  const build = (spaceId: string, mode?: "boot" | "adopt"): ServiceSupervisor => {
    const { db } = o.space(spaceId);
    const host = o.onHost(spaceId);
    const sup = new ServiceSupervisor({
      spaceId,
      db,
      hub: o.hub,
      processes: () => {
        const launcher = o.launcher(spaceId);
        const start = (opts: Parameters<ServiceSupervisorStart>[0]) =>
          launcher.start({
            user: opts.user,
            argv: opts.argv,
            cwd: opts.cwd,
            env: opts.env,
            label: opts.label,
            // Secret files and proxy bindings go when its processes end, as a program run's do.
            jobId: opts.key,
            killGroupOnExit: true,
          });
        if (host || !o.runtime) return { start };
        // A VM keeps its processes across a server restart; the guest agent lists and reattaches them.
        const guest = new GuestLauncher(() => (o.runtime as SpaceRuntime).agent(spaceId), o.asUser(spaceId));
        return {
          start,
          running: () => guest.running(SERVICE_LABEL),
          attach: (procId: string) => guest.attach(procId),
        };
      },
      online: () => online(spaceId),
      prepare: (p) => o.prepare(spaceId, p),
      personForRunAs: o.personForRunAs,
      mayActAs: (personId) => o.mayActAs(spaceId, personId),
      apiEnv: (serviceId, launchId, personId) => ({
        TURNPANEL_URL: o.apiUrl(spaceId),
        TURNPANEL_TOKEN: o.tokens.issueServiceToken(spaceId, serviceId, launchId, personId),
      }),
      redactions: () => o.redactions(spaceId),
      linuxUser: (runAs) => (runAs === "space" ? SPACE_RUNNER_USER : `m-${runAs}`),
      defaultCwd: "/work",
      mapPath: (path) => o.layout.workdir(spaceId, path),
      logDir: join(o.layout.dir(spaceId), "services"),
      probe: probeFor(spaceId),
      actorName: (a) =>
        a.type === "job"
          ? (o.jobTitle(spaceId, a.id) ?? (a.personId ? o.personName(a.personId) : null))
          : a.personId
            ? o.personName(a.personId)
            : null,
      notify: (n) => {
        o.notifications.send({
          ...(n.to.length > 0 ? { to: n.to } : { roles: ["admin"] }),
          kind: "service.failed",
          spaceId,
          title: n.title,
          body: n.body,
          link: { route: `/spaces/${spaceId}/automations/services/${n.serviceId}` },
          source: { kind: "system", id: n.serviceId },
        });
      },
      ...(o.log ? { log: (line: string) => o.log?.(`Services of space ${spaceId}: ${line}`) } : {}),
    });
    databases.set(spaceId, db);
    // On the host nothing outlived the last server, so this is the space starting; a running VM may still run them.
    if (online(spaceId))
      void sup
        .reconcile(mode ?? (host ? "boot" : "adopt"))
        .catch((e) => o.log?.(`Services of space ${spaceId}: ${(e as Error).message}`));
    return sup;
  };

  const forSpace = (spaceId: string, mode?: "boot" | "adopt"): ServiceSupervisor => {
    let sup = supervisors.get(spaceId);
    // Its database was closed under it (a restore, a release): it starts again on the one open now.
    if (sup && databases.get(spaceId)?.isOpen === false) {
      void sup.close({ stopProcesses: false });
      supervisors.delete(spaceId);
      sup = undefined;
    }
    if (!sup) {
      sup = build(spaceId, mode);
      supervisors.set(spaceId, sup);
    }
    return sup;
  };

  o.runtime?.on("status", (e) => {
    const sup = supervisors.get(e.spaceId);
    if (e.status === "running") {
      if (o.closed(e.spaceId)) return;
      // Built now, it reconciles by itself; one that already watched the space sees it boot.
      if (!sup) forSpace(e.spaceId, "boot");
      else
        void sup
          .reconcile("boot")
          .catch((err) => o.log?.(`Services of space ${e.spaceId}: ${(err as Error).message}`));
    } else if (sup && e.previous === "running") sup.spaceStopped();
  });

  registerServiceTools(o.registry, {
    isContainer: (id) => o.isContainer?.(id) === true,

    async importProfile(id, user) {
      const agent = o.runtime?.agent(id);
      if (!agent?.importProfile || !(await agent.hello()).capabilities.includes("desktop.importProfile"))
        throw new ApiError("unavailable", "Update the container image before importing a profile.");
      return agent.importProfile(user);
    },
    async installDesktop(id, member) {
      if (!o.isContainer?.(id) || o.onHost(id) || !online(id))
        throw new ApiError("unavailable", "A running container is required.");
      const user = `m-${member}`;
      const home = o.layout.home(id, user);
      const root = join(home, ".local/share/turnpanel/desktop");
      const launcher = o.launcher(id);
      for (const [path, bytes] of desktopFonts()) {
        await launcher.writeFile({ user, path: join(home, path), bytes, mode: 0o600 });
      }
      for (const name of [
        "bar.css",
        "bar.json",
        "obsidian.png",
        "sway.conf",
        "step.py",
        "tiling.py",
        "pointer.py",
        "view.py",
        "record.py",
        "turnpanel-desktop",
      ]) {
        const bytes = readFileSync(new URL(`../services/desktop/${name}`, import.meta.url));
        await launcher.writeFile({
          user,
          path: join(root, name),
          bytes,
          mode: name === "turnpanel-desktop" ? 0o700 : 0o600,
        });
      }
      return join(root, "turnpanel-desktop");
    },
    space: (id) => forSpace(id),
    shortIdOf: o.shortIdOf,
    reviewed(personId, spaceId, id, approved) {
      // The decision is committed. A missing chat must never interrupt the restart.
      try {
        o.director?.serviceReviewed(personId, spaceId, id, approved);
      } catch (error) {
        o.log?.(`Could not deliver service decision to Director: ${String(error)}`);
      }
    },
    requestReview(spaceId, personId, service) {
      const inline = o.director?.active(personId);
      if (inline) o.hub.publish(`director:${personId}`, { type: "director.changed" });
      o.notifications.send({
        to: [personId],
        kind: "service.update_requested",
        spaceId,
        title: "Review a service update",
        body: `${service.name} has proposed settings. Review the changes before they take effect.`,
        link: { route: inline ? "/director" : `/spaces/${spaceId}/automations/services/${service.id}` },
        source: { kind: "system", id: service.id },
      });
    },
  });

  const close = async (spaceId: string) => {
    const sup = supervisors.get(spaceId);
    supervisors.delete(spaceId);
    databases.delete(spaceId);
    await sup?.close({ stopProcesses: o.onHost(spaceId) });
  };

  return {
    forSpace,
    apiLaunchIdentity: (spaceId, serviceId, launchId) => {
      const supervisor = supervisors.get(spaceId);
      return supervisor ? supervisor.apiLaunchIdentity(serviceId, launchId) : false;
    },
    forget: close,
    async stop() {
      await Promise.all([...supervisors.keys()].map((id) => close(id)));
    },
  };
}

type ServiceSupervisorStart = ReturnType<
  ConstructorParameters<typeof ServiceSupervisor>[0]["processes"]
>["start"];
