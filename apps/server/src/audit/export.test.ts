import type { AuditEvent } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { toCsv, toJsonl, toOcsf } from "./export.js";

const base = { node: "node_a", workspace: "wks_acme", prevHash: "0".repeat(64), hash: "1".repeat(64) };

const signIn: AuditEvent = {
  ...base,
  id: "aud_1",
  time: "2026-03-01T09:00:00.000Z",
  seq: 1,
  actor: { type: "person", id: "usr_sam", via: "session", ip: "203.0.113.7", userAgent: "Firefox" },
  action: "session.sign_in",
  category: "authentication",
  outcome: "success",
};

const denied: AuditEvent = {
  ...base,
  id: "aud_2",
  time: "2026-03-01T09:00:05.250Z",
  seq: 2,
  actor: { type: "job", id: "job_9", person: "usr_sam", harness: "claude-code" },
  action: "access.denied",
  category: "authorization",
  outcome: "denied",
  reason: "forbidden",
  target: { type: "secret", id: "sec_1", name: 'Deploy key, "prod"', space: "spc_1" },
  details: { tool: "secrets.read" },
};

describe("OCSF", () => {
  it("maps a sign-in to Authentication", () => {
    expect(toOcsf(signIn)).toEqual({
      class_uid: 3002,
      class_name: "Authentication",
      category_uid: 3,
      activity_name: "Sign in",
      time: Date.UTC(2026, 2, 1, 9, 0, 0),
      actor: { type: "person", id: "usr_sam", via: "session", user_agent: "Firefox" },
      src_endpoint: { ip: "203.0.113.7" },
      status: "Success",
      metadata: { uid: "aud_1", product: { name: "TurnPanel" }, version: "1.5.0" },
      unmapped: {
        action: "session.sign_in",
        category: "authentication",
        outcome: "success",
        node: "node_a",
        seq: 1,
        workspace: "wks_acme",
      },
    });
  });

  it("maps a denied tool call to API Activity with the reason as status detail", () => {
    const o = toOcsf(denied);
    expect(o).toMatchObject({
      class_uid: 6003,
      class_name: "API Activity",
      category_uid: 6,
      activity_name: "Denied",
      status: "Failure",
      status_detail: "forbidden",
      time: Date.UTC(2026, 2, 1, 9, 0, 5, 250),
    });
    expect(o.src_endpoint).toBeUndefined();
    expect(o.unmapped).toMatchObject({
      outcome: "denied",
      target: { type: "secret", id: "sec_1" },
      details: { tool: "secrets.read" },
    });
  });
});

describe("CSV", () => {
  it("writes the core columns and quotes commas, quotes and formula starts", () => {
    const csv = toCsv([signIn, { ...denied, target: { type: "secret", name: "=cmd" } }, denied]);
    const rows = csv.split("\r\n");
    expect(rows[0]).toBe(
      "seq,id,time,actor_type,actor_id,actor_person,action,category,outcome,space,target_type,target_id,reason",
    );
    expect(rows[1]).toBe(
      "1,aud_1,2026-03-01T09:00:00.000Z,person,usr_sam,,session.sign_in,authentication,success,,,,",
    );
    expect(rows[3]).toBe(
      "2,aud_2,2026-03-01T09:00:05.250Z,job,job_9,usr_sam,access.denied,authorization,denied,spc_1,secret,sec_1,forbidden",
    );
    expect(csv.endsWith("\r\n")).toBe(true);
  });

  it("quotes cells that contain separators", () => {
    const csv = toCsv([{ ...signIn, actor: { type: "person", id: 'odd,"id"' } }]);
    expect(csv).toContain('"odd,""id"""');
    expect(toCsv([{ ...signIn, actor: { type: "person", id: "=SUM(A1)" } }])).toContain("'=SUM(A1)");
  });
});

describe("JSONL", () => {
  it("writes events then seals, one per line", () => {
    const seal = {
      segment: "000001",
      firstSeq: 1,
      lastSeq: 2,
      lastHash: "h",
      count: 2,
      from: "a",
      to: "b",
      clockOffsetMs: 0,
      signature: "sig",
    };
    const out = toJsonl([signIn, denied], [seal]).trimEnd().split("\n");
    expect(out).toHaveLength(3);
    expect(JSON.parse(out[0] ?? "")).toEqual(signIn);
    expect(JSON.parse(out[2] ?? "")).toEqual({ seal });
    expect(toJsonl([], [])).toBe("");
  });
});
