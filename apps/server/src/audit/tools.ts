import type { KeyObject } from "node:crypto";
import {
  ApiError,
  AUDIT_CATEGORIES,
  type AuditCategory,
  type AuditEvent,
  findTool,
  type Principal,
  type SpaceRole,
  workspaceTools,
} from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import { describeEvent, type ResolveName } from "./describe.js";
import { toCsv, toJsonl, toOcsf } from "./export.js";
import type { AuditFilter } from "./index-db.js";
import type { AuditLog } from "./log.js";

export interface AuditToolsDeps {
  log: AuditLog;
  /** The node's Ed25519 public key, to check seal signatures. */
  publicKey: KeyObject;
  /** The role a person effectively holds in a space (the broker's `effectiveSpaceRole`). */
  spaceRole(personId: string, spaceId: string): SpaceRole | undefined;
  /** Display names for people, spaces and jobs, for the plain-words summaries. */
  resolveName: ResolveName;
}

/** Most events one export may hold; beyond it the caller narrows the range (quota, not truncation). */
const MAX_EXPORT_EVENTS = 100_000;
const PAGE = 500;
/** Raw events looked at for one Activity page, so a quiet slice of a busy log can't run unbounded. */
const MAX_SCAN = 10_000;

// Members don't see these in a space's Activity (audit.md §8).
const HIDDEN_FROM_MEMBERS: ReadonlySet<AuditCategory> = new Set(["network", "authorization"]);

type Filter = Record<string, string | number | undefined>;

function toFilter(input: Filter): AuditFilter {
  const category = typeof input.category === "string" ? input.category : undefined;
  if (category !== undefined && !(AUDIT_CATEGORIES as readonly string[]).includes(category)) {
    throw new ApiError(
      "invalid_input",
      `"${category}" is not an audit category. Use one of: ${AUDIT_CATEGORIES.join(", ")}.`,
    );
  }
  const filter: AuditFilter = {};
  for (const key of ["from", "to", "actor", "action", "space", "target"] as const) {
    const v = input[key];
    if (typeof v === "string") filter[key] = v;
  }
  if (category !== undefined) filter.category = category as AuditCategory;
  if (typeof input.outcome === "string") filter.outcome = input.outcome as AuditEvent["outcome"];
  return filter;
}

/** Which filters were used, never their values (an actor id or target could itself be sensitive). */
function usedFilters(input: Filter): string[] {
  return Object.entries(input)
    .filter(([key, v]) => v !== undefined && key !== "format" && key !== "cursor" && key !== "limit")
    .map(([key]) => key);
}

function personOf(p: Principal): string {
  if (!p.personId) throw new ApiError("unauthenticated", "Sign in first.");
  return p.personId;
}

/** Every event matching a filter, oldest first, up to the export limit (the same for the API and the host command). */
export function collectAuditEvents(log: AuditLog, filter: AuditFilter): AuditEvent[] {
  const events: AuditEvent[] = [];
  let cursor: string | undefined;
  do {
    const page = log.query(filter, { limit: PAGE, ...(cursor ? { cursor } : {}) });
    events.push(...page.events);
    if (events.length > MAX_EXPORT_EVENTS) {
      throw new ApiError(
        "quota_exceeded",
        `That range holds more than ${MAX_EXPORT_EVENTS} events. Narrow the dates or filters and export in parts.`,
      );
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  // The log answers newest first; a file reads oldest first.
  return events.reverse();
}

export function renderAuditExport(
  log: AuditLog,
  events: AuditEvent[],
  format: "jsonl" | "ocsf" | "csv",
): { contentType: string; body: string } {
  if (format === "csv") return { body: toCsv(events), contentType: "text/csv; charset=utf-8" };
  if (format === "ocsf") {
    return {
      body: events.length ? `${events.map((e) => JSON.stringify(toOcsf(e))).join("\n")}\n` : "",
      contentType: "application/x-ndjson",
    };
  }
  const first = events[0];
  const last = events[events.length - 1];
  // Include the seals that cover the exported range so the file verifies offline.
  const seals =
    first && last ? log.seals().filter((s) => s.lastSeq >= first.seq && s.firstSeq <= last.seq) : [];
  return { body: toJsonl(events, seals), contentType: "application/x-ndjson" };
}

const ownAction = (e: AuditEvent, me: string) => e.actor.person === me || e.actor.id === me;

export function registerAuditTools(registry: ToolRegistry, deps: AuditToolsDeps): void {
  const { log } = deps;

  registry.implement(workspaceTools.auditQuery, (input, ctx) => {
    const filter = toFilter(input);
    const { events, nextCursor } = log.query(filter, {
      limit: input.limit,
      ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    });
    // Recorded after the read so the query does not list itself.
    ctx.audit({
      action: "audit.queried",
      outcome: "success",
      target: { type: "audit" },
      details: { filters: usedFilters(input), count: events.length },
    });
    return { items: events, next: nextCursor };
  });

  registry.implement(workspaceTools.auditExport, (input, ctx) => {
    const filter = toFilter(input);
    const events = collectAuditEvents(log, filter);
    const { contentType, body } = renderAuditExport(log, events, input.format);
    ctx.audit({
      action: "audit.exported",
      outcome: "success",
      target: { type: "audit" },
      details: {
        format: input.format,
        count: events.length,
        ...(input.from ? { from: input.from } : {}),
        ...(input.to ? { to: input.to } : {}),
      },
    });
    return { contentType, body, count: events.length };
  });

  registry.implement(workspaceTools.auditVerify, () => log.verify(deps.publicKey));

  registry.implement(workspaceTools.activityList, (input, ctx) => {
    const me = personOf(ctx.principal);
    const spaceId = ctx.spaceId as string;
    const role = deps.spaceRole(me, spaceId);
    const admin = role === "admin";
    const allowedSpaces = ctx.principal.spaces;
    const inScope = (e: AuditEvent): boolean => {
      if (allowedSpaces === "all") return true;
      const s = e.context?.space ?? e.target?.space;
      return s === undefined || allowedSpaces.includes(s);
    };

    // What the caller's Director did for them, everywhere (director.md section 13): its calls are the record, so its
    // tool calls stay, except reads and refusals.
    const director = input.via === "director";
    const visible = (e: AuditEvent): boolean => {
      if (director) {
        if (e.actor.via !== "director" || !ownAction(e, me) || !inScope(e)) return false;
        if (e.action !== "tool.called") return true;
        if (e.outcome !== "success") return false;
        const name = e.target?.name;
        return !!name && findTool(name)?.access !== "read" && !name.startsWith("director.");
      }
      // Every tool call is its own noise; the specific events beside it carry the meaning.
      if (e.action === "tool.called") return false;
      if (input.personal) return ownAction(e, me) && inScope(e);
      if (admin) return true;
      if (ownAction(e, me)) return true;
      if (HIDDEN_FROM_MEMBERS.has(e.category)) return false;
      // Someone else's personal secret is theirs; members don't see that it exists.
      if (e.category === "secret" && e.details?.owner === "person") return false;
      return true;
    };
    // Other people's network addresses are for admins (audit.md §8).
    const redact = (e: AuditEvent): AuditEvent => {
      if (admin || ownAction(e, me) || (!e.actor.ip && !e.actor.userAgent)) return e;
      const { ip: _ip, userAgent: _ua, ...actor } = e.actor;
      return { ...e, actor };
    };

    const filter: AuditFilter = input.personal || director ? { actor: me } : { space: spaceId };
    const items: (AuditEvent & { summary: string })[] = [];
    let cursor = input.cursor;
    let next: string | null = null;
    let scanned = 0;
    scan: for (;;) {
      const page = log.query(filter, { limit: PAGE, ...(cursor ? { cursor } : {}) });
      for (const [i, event] of page.events.entries()) {
        scanned += 1;
        if (visible(event)) {
          const shown = redact(event);
          items.push({ ...shown, summary: describeEvent(shown, deps.resolveName) });
          if (items.length === input.limit) {
            next = i < page.events.length - 1 || page.nextCursor !== null ? String(event.seq) : null;
            break scan;
          }
        }
      }
      next = page.nextCursor;
      if (page.nextCursor === null) break;
      if (scanned >= MAX_SCAN) break;
      cursor = page.nextCursor;
    }
    return { items, next };
  });
}
