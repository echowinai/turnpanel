import {
  ApiError,
  type AppOpen,
  type AuditRecordInput,
  appTools,
  type JobOrigin,
  jobTools,
  type Principal,
} from "@turnpanel/api";
import type { JobLink } from "@turnpanel/app-sdk/protocol";
import type { Broker } from "../broker/broker.js";
import type { ToolRegistry } from "../registry/registry.js";
import { grantAllows } from "./manifest.js";
import type { AppService } from "./service.js";
import type { AppSessions } from "./sessions.js";

const appsList = appTools.appsList;

/**
 * How long opening an app built on an older runtime waits for its rebuild (apps.md §4, "Rebuilt on a newer runtime"), so
 * the first open after an update loads the new build once rather than the old one and then the new one.
 */
export const REFRESH_WAIT_MS = 3_000;

/** What the bridge needs to know of a job to let an app link to it. */
export interface BridgeJob {
  id: string;
  title: string;
  status: string;
  origin?: JobOrigin | undefined;
  archivedAt: string | null;
}

export interface AppBridgeDeps {
  registry: ToolRegistry;
  broker: Broker;
  sessions: AppSessions;
  apps: AppService;
  audit: { record(input: AuditRecordInput): unknown };
  displayName(personId: string): string;
  /** A job of the space, for `job.check` and `job.open`; undefined when there is no such job. */
  job?(spaceId: string, jobId: string): BridgeJob | undefined;
  /** Calls allowed per app and person in `windowMs`. */
  rate?: { calls: number; windowMs: number };
  clock?: () => number;
}

/** What the person-and-app pair may do with live data, from the grants (apps.md §2). */
export function topicsFor(capabilities: readonly string[]): string[] {
  const topics = ["db.changed", "storage.changed"];
  const has = (tool: string) => capabilities.includes(`tools:${tool}`);
  if (has("harnesses.usage")) topics.push("usage.changed", "account.changed");
  if (has("jobs.start")) topics.push("job.status");
  if (has("memory.search")) topics.push("memory.changed");
  return topics;
}

/**
 * The host side of the app bridge, behind the UI's relay (api.md §3, apps.md §2). An app's page can only talk
 * to the UI page that holds it; the UI sends each call here with the app session token and the person's own
 * session. The call becomes a registry call with an **app** principal: the person's rights, narrowed to what the
 * manifest declared. Nothing here widens access, and the broker still decides.
 */
export class AppBridge {
  private readonly calls = new Map<string, number[]>();

  constructor(private readonly deps: AppBridgeDeps) {}

  /** Opens an app for a signed-in person and returns the token the page carries. */
  open(principal: Principal, spaceId: string, appId: string): AppOpen {
    if (principal.caller !== "session" || !principal.personId) {
      throw new ApiError("forbidden", "Apps open in the TurnPanel app, for a signed-in person.");
    }
    const decision = this.deps.broker.decide(principal, appsList, spaceId, {});
    if (!decision.allowed) throw new ApiError(decision.code, decision.message);
    const app = this.deps.apps.installed(spaceId, appId);
    if (!app.enabled)
      throw new ApiError(
        "conflict",
        `${app.manifest.name} is turned off. A space member can turn it on from the Apps page.`,
      );
    const page = this.deps.apps.builtPage(spaceId, appId);
    if (!page) {
      throw new ApiError(
        "conflict",
        `${app.manifest.name} has no build. Run apps.install again to rebuild it.`,
      );
    }
    // Built on an older runtime: rebuild it from the same source in the background; the page reopens on it.
    if (this.deps.apps.buildIsStale(spaceId, appId))
      void this.deps.apps.refreshBuild(spaceId, appId).catch(() => {});
    const session = this.deps.sessions.issue({ appId, spaceId, personId: principal.personId });
    return {
      ...session,
      app: {
        id: app.id,
        name: app.manifest.name,
        iconUrl: this.deps.apps.iconUrl(spaceId, app.manifest),
        version: app.version,
        views: app.manifest.views,
      },
      capabilities: app.grants.capabilities,
      topics: topicsFor(app.grants.capabilities),
      contentUrl: `/app-content/${encodeURIComponent(spaceId)}/${encodeURIComponent(appId)}/${page.buildId}`,
      context: {
        appId,
        person: { displayName: this.deps.displayName(principal.personId) },
        sdkVersion: "1",
      },
    };
  }

  /**
   * Opens an app as `open` does, but when its build is being refreshed onto the current runtime, waits up to
   * REFRESH_WAIT_MS for that and opens the new build. A slower or failed rebuild leaves the open on the last build.
   */
  async openCurrent(principal: Principal, spaceId: string, appId: string): Promise<AppOpen> {
    const first = this.open(principal, spaceId, appId);
    if (!this.deps.apps.buildIsStale(spaceId, appId)) return first;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.deps.apps.refreshBuild(spaceId, appId).catch(() => {}),
      new Promise((resolve) => {
        timer = setTimeout(resolve, REFRESH_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (this.deps.apps.builtPage(spaceId, appId)?.buildId === first.contentUrl.split("/").pop()) return first;
    this.close(first.token);
    return this.open(principal, spaceId, appId);
  }

  close(token: string, session?: Principal | null): void {
    const claims = this.deps.sessions.verify(token);
    if (
      claims &&
      session !== undefined &&
      (session?.caller !== "session" || session.personId !== claims.personId)
    )
      throw new ApiError("forbidden", "This app belongs to another session.");
    if (claims) this.deps.sessions.close(claims.openId);
  }

  /**
   * Whether an app may send the person to one of its jobs or show its chat (`job.check`, `job.open`, `job.embed`,
   * apps.md §2), and in what state
   * the job is. Only jobs the app started (their origin is the app) and only with `tools:jobs.start`; the person
   * must also be able to read the space's jobs. A deleted job answers `missing`, never an error, so a button can be
   * disabled; a job someone else started is refused.
   */
  jobLink(
    session: Principal | null,
    token: string,
    jobId: string,
    purpose: "open" | "embed" = "open",
  ): JobLink {
    const claims = this.deps.sessions.verify(token);
    if (!claims) throw new ApiError("unauthenticated", "This app's session ended. Reload the app.");
    if (session?.caller !== "session" || session.personId !== claims.personId) {
      throw new ApiError("forbidden", "This app session belongs to someone else.");
    }
    const app = this.deps.apps.store(claims.spaceId).get(claims.appId);
    if (!app?.enabled)
      throw new ApiError("conflict", "This app was turned off or removed. Close it and reopen.");
    const refuse = (message: string) => {
      const refused = new ApiError("forbidden", message);
      this.logFailure(claims, `job.${purpose}`, refused);
      return refused;
    };
    if (!app.grants.capabilities.includes("tools:jobs.start")) {
      throw refuse("This app didn't declare tools:jobs.start, so it has no jobs to open.");
    }
    const decision = this.deps.broker.decide(session, jobTools.jobsGet, claims.spaceId, { jobId });
    if (!decision.allowed) throw new ApiError(decision.code, decision.message);
    const job = this.deps.job?.(claims.spaceId, jobId);
    if (!job) return { jobId, state: "missing" };
    if (job.origin?.kind !== "app" || job.origin.appId !== claims.appId) {
      throw refuse("An app can open only the jobs it started.");
    }
    return {
      jobId,
      state: job.archivedAt ? "archived" : "available",
      title: job.title,
      status: job.status,
    };
  }

  /**
   * What the UI forwards from an open app: its console warnings and errors and uncaught errors. Same token and
   * same person as a call; the entries go to the app's log for `apps.logs` (apps.md section 4).
   */
  log(
    session: Principal | null,
    token: string,
    view: string | null,
    entries: readonly { level: "warn" | "error"; source: "console" | "error"; message: string }[],
  ): void {
    const claims = this.deps.sessions.verify(token);
    if (!claims) throw new ApiError("unauthenticated", "This app's session ended. Reload the app.");
    if (session?.caller !== "session" || session.personId !== claims.personId) {
      throw new ApiError("forbidden", "This app session belongs to someone else.");
    }
    for (const e of entries.slice(0, 50)) {
      this.deps.apps.logs.add(claims.spaceId, claims.appId, {
        level: e.level,
        source: e.source,
        message: e.message,
        personId: claims.personId,
        view,
      });
    }
  }

  async call(
    session: Principal | null,
    token: string,
    tool: string,
    args: unknown,
    requestId?: string,
  ): Promise<unknown> {
    const claims = this.deps.sessions.verify(token);
    if (!claims) throw new ApiError("unauthenticated", "This app's session ended. Reload the app.");
    // The token is bound to a person, and only that person's own session may present it.
    if (session?.caller !== "session" || session.personId !== claims.personId) {
      throw new ApiError("forbidden", "This app session belongs to someone else.");
    }
    const app = this.deps.apps.store(claims.spaceId).get(claims.appId);
    if (!app?.enabled)
      throw new ApiError("conflict", "This app was turned off or removed. Close it and reopen.");

    const principal: Principal = {
      caller: "app",
      personId: claims.personId,
      spaces: [claims.spaceId],
      appId: claims.appId,
      origin: session.origin,
      ...(session.ip ? { ip: session.ip } : {}),
      ...(session.userAgent ? { userAgent: session.userAgent } : {}),
    };
    const actor = { type: "app" as const, id: claims.appId, person: claims.personId, via: "app" as const };
    const target = { type: "tool", name: tool, space: claims.spaceId };

    this.checkRate(claims.appId, claims.personId);

    // The app's own tools are registry tools like any other (apps.<id>.<name>); the registry audits the call.
    // Another app's tools are not the app's to call.
    const own = tool.startsWith(`apps.${claims.appId}.`);
    if (!own && tool.startsWith("apps.app_")) {
      const refused = new ApiError("forbidden", `An app can call only its own tools, not ${tool}.`);
      this.logFailure(claims, tool, refused);
      throw refused;
    }

    const grant = own ? { allowed: true as const } : grantAllows(app.grants.capabilities, tool, args);
    if (!grant.allowed) {
      this.deps.audit.record({
        actor,
        action: "access.denied",
        outcome: "denied",
        reason: "not_declared",
        target,
        context: { space: claims.spaceId, ...(requestId ? { request: requestId } : {}) },
      });
      const refused = new ApiError("forbidden", grant.message ?? `This app didn't declare ${tool}.`, {
        reason: "not_declared",
      });
      this.logFailure(claims, tool, refused);
      throw refused;
    }
    try {
      return await this.deps.registry.call({
        principal,
        tool,
        space: claims.spaceId,
        input: args,
        ...(requestId ? { requestId } : {}),
      });
    } catch (error) {
      this.logFailure(claims, tool, error);
      throw error;
    }
  }

  /** A call the host refused or that failed, for `apps.logs`: the tool and why, never the arguments. */
  private logFailure(
    claims: { appId: string; spaceId: string; personId: string },
    tool: string,
    error: unknown,
  ) {
    const e = ApiError.from(error);
    this.deps.apps.logs.add(claims.spaceId, claims.appId, {
      level: "error",
      source: "bridge",
      message: `${tool} failed (${e.code}): ${e.message}`,
      personId: claims.personId,
      view: null,
    });
  }

  private checkRate(appId: string, personId: string): void {
    const { calls, windowMs } = this.deps.rate ?? { calls: 600, windowMs: 60_000 };
    const now = this.deps.clock?.() ?? Date.now();
    const key = `${appId}/${personId}`;
    const recent = (this.calls.get(key) ?? []).filter((t) => t > now - windowMs);
    if (recent.length >= calls) {
      const retryAfter = Math.max(1, Math.ceil(((recent[0] as number) + windowMs - now) / 1000));
      this.calls.set(key, recent);
      throw new ApiError(
        "rate_limited",
        `This app is calling too fast. Try again in ${retryAfter} seconds.`,
        { retryAfter },
      );
    }
    recent.push(now);
    this.calls.set(key, recent);
  }
}
