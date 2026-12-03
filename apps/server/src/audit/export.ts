import { type AuditEvent, OCSF_CLASS } from "@turnpanel/api";
import { canonicalize } from "./canonical-json.js";
import { CORE_COLUMNS, coreColumns } from "./columns.js";
import type { Seal } from "./seal.js";

/**
 * TurnPanel JSONL: one canonical-JSON event per line, byte-for-byte what was hashed, followed by
 * one `{"seal": ...}` line per seal. Events keep their own line so an offline verifier can
 * recompute each hash without reformatting anything.
 */
export function toJsonl(events: readonly AuditEvent[], seals: readonly Seal[] = []): string {
  const lines = events.map((e) => canonicalize(e));
  for (const s of seals) lines.push(canonicalize({ seal: s }));
  return lines.length ? `${lines.join("\n")}\n` : "";
}

export type OcsfEvent = Record<string, unknown>;

export function toOcsf(event: AuditEvent): OcsfEvent {
  const cls = OCSF_CLASS[event.category];
  const verb = event.action.slice(event.action.indexOf(".") + 1).replaceAll("_", " ");
  const a = event.actor;
  return dropEmpty({
    class_uid: cls.uid,
    class_name: cls.name,
    category_uid: Math.floor(cls.uid / 1000),
    activity_name: verb.charAt(0).toUpperCase() + verb.slice(1),
    time: Date.parse(event.time),
    actor: dropEmpty({
      type: a.type,
      id: a.id,
      person: a.person,
      via: a.via,
      user_agent: a.userAgent,
      harness: a.harness,
    }),
    src_endpoint: a.ip ? { ip: a.ip } : undefined,
    status: event.outcome === "success" ? "Success" : "Failure",
    status_detail: event.reason ?? (event.outcome === "denied" ? "denied" : undefined),
    metadata: { uid: event.id, product: { name: "TurnPanel" }, version: "1.5.0" },
    unmapped: dropEmpty({
      action: event.action,
      category: event.category,
      outcome: event.outcome,
      node: event.node,
      seq: event.seq,
      workspace: event.workspace,
      target: event.target,
      context: event.context,
      details: event.details,
    }),
  });
}

const CSV_HEADER = [...CORE_COLUMNS, "reason"];

export function toCsv(events: readonly AuditEvent[]): string {
  const rows = [CSV_HEADER.map(csvCell)];
  for (const e of events) {
    const c = coreColumns(e);
    rows.push([...CORE_COLUMNS.map((k) => c[k]), e.reason ?? null].map(csvCell));
  }
  return `${rows.map((r) => r.join(",")).join("\r\n")}\r\n`;
}

function csvCell(value: string | number | null): string {
  if (value === null) return "";
  if (typeof value === "number") return String(value);
  // A leading = + - @ makes spreadsheets run the cell as a formula; a quote prefix defuses it.
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function dropEmpty(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}
