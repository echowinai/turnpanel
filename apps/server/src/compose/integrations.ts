import type { AuditRecordInput, SpaceRole } from "@turnpanel/api";
import type { ServerConfig } from "@turnpanel/config";
import type { Hono } from "hono";
import type { ProcessLauncher } from "../harnesses/types.js";
import type { AppEnv } from "../http/app.js";
import { revokeKey } from "../identity/keys.js";
import type { IdentityContext } from "../identity/people.js";
import {
  ConnectionStore,
  type ElicitationAsk,
  IntegrationService,
  registerIntegrationTools,
  TemplateStore,
} from "../integrations/index.js";
import { registerSpaceGrants } from "../integrations/space-grants.js";
import type { JobService } from "../jobs/job-service.js";
import type { NotificationService } from "../notifications/service.js";
import type { ToolRegistry } from "../registry/registry.js";
import type { SpaceSecrets } from "../secrets/store.js";
import type { SpaceStore } from "../spaces/space-store.js";
import type { Database } from "../storage/database.js";

/** A connection's own page in the space's settings, where its error, sign-in and settings are (integrations.md §6). */
export const connectionRoute = (spaceId: string, connectionId: string): string =>
  `/spaces/${encodeURIComponent(spaceId)}/settings/integrations?connection=${encodeURIComponent(connectionId)}`;

export interface IntegrationParts {
  service: IntegrationService;
  /** Connects a space's MCP servers; call when the space opens. */
  warm(spaceId: string): Promise<void>;
  /**
   * `GET /oauth/callback/<connectionId>`: where the browser comes back after authorizing; and
   * `GET /oauth/client/<connectionId>`: the connection's client metadata document, which the server fetches.
   */
  mountCallback(app: Hono<AppEnv>): void;
  close(): Promise<void>;
}

const page = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>${title}</h1><p>${text}</p>`;

/** Integrations (integrations.md): MCP connections per space, and the OAuth return route. */
export function composeIntegrations(o: {
  registry: ToolRegistry;
  config: ServerConfig;
  cluster: Database;
  store: SpaceStore;
  nodeId: string;
  spaceDb(spaceId: string): Database;
  spaceSecrets: SpaceSecrets;
  launcher(spaceId: string): ProcessLauncher;
  /**
   * Where a space's stdio servers start, from their side: the space folder, `/space` in a VM. A space without a VM
   * (Computer, a local space) has no `/space`, so its own folder on the host.
   */
  workdir?(spaceId: string): string;
  linuxUser(personId: string): string;
  audit: { record(input: AuditRecordInput): unknown };
  publicUrl(): string;
  notifications: NotificationService;
  /** API keys for links to other spaces. */
  identity: IdentityContext;
  /** The server's own HTTP app, for links to other spaces (set once the app exists). */
  app(): Hono<AppEnv> | undefined;
  /** Role in the other space for copying connections and granting tool access. */
  spaceRole(personId: string, spaceId: string): SpaceRole | undefined;
  /** A space's jobs, where a server's request for input is asked and its progress shown (integrations.md section 4). */
  jobs?(spaceId: string): JobService;
}): IntegrationParts {
  const templates = new TemplateStore(o.cluster);
  const service = new IntegrationService({
    spaceDb: o.spaceDb,
    secrets: o.spaceSecrets,
    templates,
    config: () => o.config,
    launcher: o.launcher,
    ...(o.workdir ? { workdir: (spaceId: string) => o.workdir?.(spaceId) ?? "/space" } : {}),
    linuxUser: o.linuxUser,
    audit: o.audit,
    redirectUrl: (id) => `${o.publicUrl()}/oauth/callback/${id}`,
    clientMetadataUrl: (id) => `${o.publicUrl()}/oauth/client/${id}`,
    // As an outside MCP client: the request arrives as from the outside listener, so an API key is
    // accepted exactly as it would be from elsewhere, and nothing about being in process widens it.
    selfFetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const app = o.app();
      if (!app) throw new Error("the server is still starting");
      return app.fetch(new Request(input, init), { listener: "proxy", remoteAddress: undefined });
    }) as typeof fetch,
    ...(o.jobs
      ? {
          ask: (
            spaceId: string,
            jobId: string,
            request: ElicitationAsk,
            signal: AbortSignal,
            tool?: string,
          ) => {
            const jobs = o.jobs?.(spaceId);
            if (!jobs) return Promise.resolve({ action: "decline" as const });
            const callId = tool ? jobs.runningCallOf(jobId, tool) : undefined;
            return jobs.ask(jobId, { ...request, ...(callId ? { callId } : {}) }, signal);
          },
          progress: (
            spaceId: string,
            jobId: string,
            tool: string,
            p: { message?: string; progress?: number; total?: number },
          ) => {
            const jobs = o.jobs?.(spaceId);
            const callId = jobs?.runningCallOf(jobId, tool);
            if (jobs && callId) jobs.noteProgress(jobId, callId, p);
          },
        }
      : {}),
    notify: (e) => {
      const admins = o.cluster
        .all<{ user_id: string }>(
          `select user_id from people where removed_at is null and (role in ('owner', 'admin')
             or user_id in (select user_id from space_members where space_id = ? and role = 'admin'))`,
          [e.spaceId],
        )
        .map((r) => r.user_id);
      o.notifications.send({
        to: e.personId ? [e.personId] : admins,
        kind: e.problem === "needs_authorization" ? "integration.needs_sign_in" : "integration.failing",
        spaceId: e.spaceId,
        title:
          e.problem === "needs_authorization"
            ? "An integration needs you to sign in"
            : "An integration is failing",
        body: e.message,
        link: { route: connectionRoute(e.spaceId, e.connectionId) },
        source: { kind: "system", id: e.connectionId },
      });
    },
  });
  registerIntegrationTools(o.registry, {
    service,
    templates,
    copyTargets: {
      isSpaceAdmin: (person, space) => o.spaceRole(person, space) === "admin",
      space: (id) => {
        const s = o.store.get(id);
        return s ? { id: s.id, name: s.name, kind: s.kind } : undefined;
      },
    },
    revokeLegacyLinkKey: (by, keyId) => revokeKey(o.identity, { by, keyId }),
  });

  registerSpaceGrants(o.registry, o.cluster, o.store, o.spaceRole);

  return {
    service,
    warm: (spaceId) => service.warm(spaceId),
    mountCallback(app) {
      // Public: the authorization server fetches it, with no session. It holds only what the sign-in shows anyway.
      app.get("/oauth/client/:id", (c) => {
        const connectionId = c.req.param("id");
        for (const space of o.store.all({ includeArchived: false })) {
          if (space.homeNodeId !== o.nodeId) continue;
          const document = service.clientMetadataDocument(space.id, connectionId);
          if (!document) continue;
          return c.json(document, 200, { "cache-control": "public, max-age=300" });
        }
        return c.json({ error: "not_found" }, 404);
      });
      app.get("/oauth/callback/:id", async (c) => {
        const html = (status: 200 | 400 | 401 | 404, title: string, text: string) =>
          c.html(page(title, text), status);
        const principal = c.get("principal");
        if (principal?.caller !== "session") {
          return html(
            401,
            "Sign in first",
            "Sign in to TurnPanel in this browser, then open the link again.",
          );
        }
        const code = c.req.query("code");
        const state = c.req.query("state");
        if (c.req.query("error") || !code || !state) {
          return html(
            400,
            "Authorization didn't finish",
            "The service didn't return a sign-in code. Go back to TurnPanel and start authorization again.",
          );
        }
        const connectionId = c.req.param("id");
        for (const space of o.store.all({ includeArchived: false })) {
          if (space.homeNodeId !== o.nodeId) continue;
          const row = new ConnectionStore(o.spaceDb(space.id)).get(connectionId);
          if (!row) continue;
          try {
            await o.registry.call({
              principal,
              tool: "integrations.authorize",
              space: space.id,
              input: {
                connectionId,
                owner: row.owner === "space" ? "space" : "person",
                callback: { code, state },
              },
              requestId: c.get("requestId"),
            });
          } catch (err) {
            return html(400, "Authorization didn't finish", (err as Error).message);
          }
          return c.redirect(connectionRoute(space.id, connectionId), 302);
        }
        return html(
          404,
          "No such connection",
          "TurnPanel has no connection waiting for this sign-in. Start it again.",
        );
      });
    },
    close: () => service.closeAll(),
  };
}
