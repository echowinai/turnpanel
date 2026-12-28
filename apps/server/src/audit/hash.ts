import { createHash } from "node:crypto";
import type { AuditEvent } from "@turnpanel/api";
import { canonicalize } from "./canonical-json.js";

/** Hex SHA-256 over the canonical JSON of the event without its `hash` field (audit.md section 2). */
export function eventHash(event: Omit<AuditEvent, "hash"> | AuditEvent): string {
  const { hash: _hash, ...rest } = event as AuditEvent;
  return createHash("sha256").update(canonicalize(rest)).digest("hex");
}

/** Call after schema validation. Include any fields stripped by the schema in the digest. */
export function matchesEventHash(raw: unknown, event: AuditEvent): boolean {
  return eventHash(raw as AuditEvent) === event.hash;
}
