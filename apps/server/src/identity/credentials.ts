import type { Principal, WorkspaceRole } from "@turnpanel/api";
import type { Authenticator } from "../http/app.js";
import { pageIsOurs } from "../http/origin.js";
import type { Database } from "../storage/database.js";
import type { TurnpanelAuth } from "./auth.js";
import { keySpaces } from "./keys.js";
import type { TokenIssuer } from "./tokens.js";
import { sameClient } from "./user-agent.js";

export { TokenIssuer } from "./tokens.js";

type Where = Pick<Principal, "origin" | "ip" | "userAgent">;

export interface CredentialResolverOptions {
  auth: TurnpanelAuth;
  db: Database;
  tokens: TokenIssuer;
  /**
   * The jobs module's answer to "does this job still exist, and is it still this person's?": a token for a deleted job
   * is refused, and so is one made for whoever owned the job before someone took it over.
   */
  isLive?: (jobId: string, personId: string | undefined) => boolean;
  serviceIdentity?: (spaceId: string, serviceId: string, launchId: string) => string | null | false;
  /**
   * The Director module's answer to "is this job still this person's current Director job, and may they have one?"
   * (director.md §3): the Director space when so, null when the token must be refused.
   */
  director?: { current(personId: string, jobId: string): { spaceId: string } | null };
  /**
   * The organization's own origins (its addresses, domains and tunnel), besides the host a request is sent to: a
   * session is used only from a page on one of them (identity.md §4).
   */
  ownOrigins?: () => readonly string[];
  now?: () => Date;
}

/**
 * Turns whatever a request carries into a principal (api.md §3), or null. Which credentials are
 * accepted depends on the listener: the internal one takes job, run and service tokens (reaching.md §1),
 * and every other listener takes sessions and keys only.
 */
export class CredentialResolver implements Authenticator {
  constructor(private readonly o: CredentialResolverOptions) {}

  async authenticate(headers: Headers, where: Where): Promise<Principal | null> {
    const common = {
      origin: where.origin,
      ...(where.ip !== undefined ? { ip: where.ip } : {}),
      ...(where.userAgent !== undefined ? { userAgent: where.userAgent } : {}),
      ...(headers.get("x-turnpanel-client") === "cli" ? { via: "cli" as const } : {}),
    };
    const authorization = headers.get("authorization");
    if (authorization !== null) {
      const match = /^Bearer\s+(\S+)$/i.exec(authorization);
      if (!match?.[1]) return null;
      const token = match[1];
      if (token.startsWith("tp_job_") || token.startsWith("tp_run_") || token.startsWith("tp_service_"))
        return this.fromToken(token, common);
      if (token.startsWith("tp_key_") && where.origin !== "internal") return this.fromKey(token, common);
      return null;
    }
    if (where.origin === "internal") return null;
    if (!pageIsOurs(headers, this.o.ownOrigins?.() ?? [])) return null;
    return this.fromSession(headers, common);
  }

  private person(id: string): { role: WorkspaceRole } | undefined {
    return this.o.db.get<{ role: WorkspaceRole }>(
      "select role from people where user_id = ? and removed_at is null",
      [id],
    );
  }

  private fromToken(token: string, common: Omit<Principal, "caller" | "spaces">): Principal | null {
    if (common.origin !== "internal") return null;
    const verified = this.o.tokens.verify(token);
    if (!verified) return null;
    if (verified.kind === "service") {
      const { spaceId, serviceId, launchId, personId } = verified.claims;
      if (this.o.serviceIdentity?.(spaceId, serviceId, launchId) !== (personId ?? null)) return null;
      return {
        ...common,
        caller: "run",
        spaces: [spaceId],
        runId: `${serviceId}.${launchId}`,
        ...(personId ? { personId, service: { id: serviceId, launchId } } : {}),
      };
    }
    const { claims } = verified;
    const personId = claims.personId;
    if (personId && !this.person(personId)) return null;
    if (verified.kind === "job") {
      if (this.o.isLive && !this.o.isLive(verified.claims.jobId, personId)) return null;
      if (verified.claims.director) {
        // A Director acts as its person in every space they reach (director.md §3), only while it is their current one.
        const role = personId ? this.person(personId)?.role : undefined;
        if (!personId || (role !== "owner" && role !== "admin")) return null;
        const current = this.o.director?.current(personId, verified.claims.jobId);
        if (!current || current.spaceId !== claims.spaceId) return null;
        return {
          ...common,
          caller: "director",
          personId,
          workspaceRole: role,
          spaces: "all",
          jobId: verified.claims.jobId,
          directorSpaceId: current.spaceId,
        };
      }
      return {
        ...common,
        caller: "job",
        spaces: [claims.spaceId],
        jobId: verified.claims.jobId,
        ...(personId ? { personId } : {}),
      };
    }
    const service = verified.claims.service;
    if (
      service &&
      (!personId || this.o.serviceIdentity?.(claims.spaceId, service.id, service.launchId) !== personId)
    )
      return null;
    // A tool program of an app acts as the app (apps.md section 6); the broker narrows it to the app's grants.
    if (verified.claims.appId) {
      return {
        ...common,
        caller: "app",
        spaces: [claims.spaceId],
        runId: verified.claims.runId,
        appId: verified.claims.appId,
        ...(service ? { service } : {}),
        ...(personId ? { personId } : {}),
      };
    }
    return {
      ...common,
      caller: "run",
      spaces: [claims.spaceId],
      runId: verified.claims.runId,
      ...(personId ? { personId } : {}),
    };
  }

  private async fromKey(
    token: string,
    common: Omit<Principal, "caller" | "spaces">,
  ): Promise<Principal | null> {
    const result = await this.o.auth.api.verifyApiKey({ body: { key: token } });
    const key = result.valid ? result.key : null;
    if (!key || key.enabled === false) return null;
    const now = (this.o.now?.() ?? new Date()).getTime();
    if (key.expiresAt && new Date(key.expiresAt).getTime() <= now) return null;
    const row = this.o.db.get<{ scope: "read" | "act" | "manage"; space_ids: string }>(
      "select scope, space_ids from api_key_scopes where key_id = ?",
      [key.id],
    );
    // A key without a scope row was not made through keys.ts; it grants nothing.
    if (!row) return null;
    const person = this.person(key.referenceId);
    if (!person) return null;
    let spaces: ReturnType<typeof keySpaces.parse>;
    try {
      spaces = keySpaces.parse(JSON.parse(row.space_ids));
    } catch {
      return null;
    }
    return {
      ...common,
      caller: "key",
      personId: key.referenceId,
      workspaceRole: person.role,
      spaces,
      scope: row.scope,
      keyId: key.id,
    };
  }

  private async fromSession(
    headers: Headers,
    common: Omit<Principal, "caller" | "spaces">,
  ): Promise<Principal | null> {
    if (!headers.get("cookie")) return null;
    const found = await this.o.auth.api.getSession({ headers });
    if (!found) return null;
    // Bound to the kind of client it was created with (identity.md §4).
    if (found.session.userAgent && common.userAgent && !sameClient(found.session.userAgent, common.userAgent))
      return null;
    const person = this.person(found.user.id);
    if (!person) return null;
    return {
      ...common,
      caller: "session",
      personId: found.user.id,
      sessionId: found.session.id,
      workspaceRole: person.role,
      spaces: "all",
    };
  }
}
