import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AuditEvent, type AuditRecordInput, workspaceTools } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { FakeFacts, session } from "../testing/fakes.js";
import { describeEvent } from "./describe.js";
import { AuditLog } from "./log.js";
import { registerAuditTools } from "./tools.js";

const NODE = "node_01jtestnodeaaaaaaaaaaaaaa";
const ALPHA = "spc_alpha";
const BETA = "spc_beta";
const facts = new FakeFacts()
  .person("usr_sam", "admin")
  .person("usr_priya", "member")
  .person("usr_lee", "member")
  .space(ALPHA)
  .space(BETA)
  .member("usr_priya", ALPHA, "member")
  .member("usr_priya", BETA, "member")
  .member("usr_lee", ALPHA, "member");

const names: Record<string, string> = {
  usr_sam: "Sam Rivera",
  usr_priya: "Priya Shah",
  usr_lee: "Lee Chen",
  [ALPHA]: "Quarterly planning",
};
const priya = {
  type: "person",
  id: "usr_priya",
  person: "usr_priya",
  via: "session",
  ip: "203.0.113.7",
} as const;
const lee = { type: "person", id: "usr_lee", person: "usr_lee", via: "session", ip: "203.0.113.9" } as const;

let dir: string;
let keys: { privateKey: KeyObject; publicKey: KeyObject };
let log: AuditLog;
let registry: ToolRegistry;
let tick: number;

const record = (input: AuditRecordInput) => log.record(input);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-audit-tools-"));
  keys = generateKeyPairSync("ed25519");
  tick = 0;
  log = new AuditLog(dir, {
    nodeId: NODE,
    workspaceId: "wks_acme",
    nodeKey: keys.privateKey,
    joinRecordHash: createHash("sha256").update("join").digest("hex"),
    clock: () => new Date(Date.UTC(2026, 2, 1, 9, 0, 0) + tick++ * 1000),
  });
  const broker = new Broker(facts);
  registry = new ToolRegistry(broker, log, [
    workspaceTools.auditQuery,
    workspaceTools.auditExport,
    workspaceTools.auditVerify,
    workspaceTools.activityList,
  ]);
  registerAuditTools(registry, {
    log,
    publicKey: keys.publicKey,
    spaceRole: (p, s) => broker.effectiveSpaceRole(p, s),
    resolveName: (id) => names[id],
  });

  record({
    actor: priya,
    action: "job.started",
    outcome: "success",
    target: { type: "job", id: "job_1", name: "Weekly report", space: ALPHA },
    context: { space: ALPHA, job: "job_1" },
    details: { harness: "claude-code" },
  });
  record({
    actor: { type: "job", id: "job_1", person: "usr_priya", via: "job" },
    action: "egress.connection",
    outcome: "success",
    target: { type: "host", name: "api.example.org", space: ALPHA },
    context: { space: ALPHA },
  });
  record({
    actor: lee,
    action: "access.denied",
    outcome: "denied",
    reason: "forbidden",
    target: { type: "tool", name: "secrets.set" },
    context: { space: ALPHA },
  });
  record({
    actor: lee,
    action: "secret.created",
    outcome: "success",
    target: { type: "secret", id: "sec_1", name: "MINE", space: ALPHA },
    context: { space: ALPHA },
    details: { owner: "person" },
  });
  record({
    actor: priya,
    action: "file.written",
    outcome: "success",
    target: { type: "file", name: "notes.md", space: BETA },
    context: { space: BETA },
  });
  record({ actor: priya, action: "session.sign_in", outcome: "success" });
});
afterEach(() => {
  log.close();
  rmSync(dir, { recursive: true, force: true });
});

const activity = (who: string, input: Record<string, unknown> = {}, space = ALPHA) =>
  registry.call({ principal: session(who), tool: "activity.list", space, input }) as Promise<{
    items: (AuditEvent & { summary: string })[];
    next: string | null;
  }>;

describe("activity.list", () => {
  it("gives space admins the whole slice, including network and authorization", async () => {
    const { items } = await activity("usr_sam");
    expect(items.map((e) => e.action)).toEqual([
      "secret.created",
      "access.denied",
      "egress.connection",
      "job.started",
    ]);
  });

  it("shows a member their own actions of every category, with their own address", async () => {
    const { items } = await activity("usr_lee");
    expect(items.map((e) => e.action)).toEqual(["secret.created", "access.denied", "job.started"]);
    expect(items[0]?.actor.ip).toBe("203.0.113.9");
    expect(items[2]?.actor.ip).toBeUndefined();
  });

  it("pages through a slice with hidden events in between", async () => {
    const first = await activity("usr_priya", { limit: 1 });
    expect(first.items).toHaveLength(1);
    expect(first.next).not.toBeNull();
    const second = await activity("usr_priya", { limit: 1, cursor: first.next ?? undefined });
    expect(second.items.map((e) => e.action)).toEqual(["job.started"]);
    expect(second.next).toBeNull();
    // Lee's page has hidden events between the visible ones.
    const lee1 = await activity("usr_lee", { limit: 1 });
    const lee2 = await activity("usr_lee", { limit: 5, cursor: lee1.next ?? undefined });
    expect([...lee1.items, ...lee2.items].map((e) => e.action)).toEqual([
      "secret.created",
      "access.denied",
      "job.started",
    ]);
    const own = await activity("usr_priya", { personal: true, limit: 2 });
    expect(own.items.map((e) => e.action)).toEqual(["session.sign_in", "file.written"]);
    const rest = await activity("usr_priya", { personal: true, limit: 5, cursor: own.next ?? undefined });
    expect(rest.items.map((e) => e.action)).toEqual(["egress.connection", "job.started"]);
    expect(rest.next).toBeNull();
  });
});

describe("audit.query, audit.export and audit.verify", () => {
  const call = (who: string, tool: string, input: unknown) =>
    registry.call({ principal: session(who), tool, input });

  it("is for admins and auditors, and records that it was read", async () => {
    await expect(call("usr_priya", "audit.query", {})).rejects.toMatchObject({ code: "forbidden" });
    const result = (await call("usr_sam", "audit.query", { category: "secret" })) as { items: AuditEvent[] };
    expect(result.items.map((e) => e.action)).toEqual(["secret.created"]);
    const queried = log.query({ action: "audit.queried" }).events;
    expect(queried).toHaveLength(1);
    expect(queried[0]?.details).toMatchObject({ filters: ["category"], count: 1 });
    expect(JSON.stringify(queried[0])).not.toContain('"secret"');
  });

  it("refuses an unknown category", async () => {
    await expect(call("usr_sam", "audit.query", { category: "bogus" })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("exports oldest first in each format and records audit.exported", async () => {
    const jsonl = (await call("usr_sam", "audit.export", { space: ALPHA })) as {
      body: string;
      count: number;
    };
    expect(jsonl.count).toBe(4);
    const lines = jsonl.body.trim().split("\n");
    expect(JSON.parse(lines[0] ?? "").action).toBe("job.started");
    const csv = (await call("usr_sam", "audit.export", { format: "csv" })) as {
      body: string;
      contentType: string;
    };
    expect(csv.contentType).toContain("text/csv");
    expect(csv.body.split("\r\n")[0]).toContain("seq,id,time");
    const ocsf = (await call("usr_sam", "audit.export", { format: "ocsf", category: "job" })) as {
      body: string;
    };
    expect(JSON.parse(ocsf.body.trim()).class_name).toBe("API Activity");
    expect(log.query({ action: "audit.exported" }).events).toHaveLength(3);
  });

  it("verifies the chain", async () => {
    const result = (await call("usr_sam", "audit.verify", {})) as { ok: boolean; firstBreak: unknown };
    expect(result.ok).toBe(true);
    expect(result.firstBreak).toBeNull();
  });
});

describe("describeEvent", () => {
  const base: AuditEvent = {
    id: "aud_1",
    time: "2026-03-01T09:00:00.000Z",
    node: NODE,
    seq: 1,
    workspace: "wks_acme",
    actor: priya,
    action: "automation.run_finished",
    category: "automation",
    outcome: "success",
    target: { type: "automation", name: "Weekly report" },
    details: { status: "succeeded" },
    prevHash: "a",
    hash: "b",
  };
  const resolve = (id: string) => names[id];

  it("writes plain sentences", () => {
    expect(describeEvent(base, resolve)).toBe(
      'Priya Shah finished running the automation "Weekly report" (succeeded)',
    );
    expect(
      describeEvent(
        { ...base, action: "space.member_added", target: { type: "person", id: "usr_lee" } },
        resolve,
      ),
    ).toBe("Priya Shah added Lee Chen to the space");
    expect(
      describeEvent(
        { ...base, actor: { type: "key", id: "key_1", person: "usr_sam" }, action: "key.used" },
        resolve,
      ),
    ).toBe("Sam Rivera (through an API key) used an API key");
  });

  it("says when something was refused or failed, and falls back for unknown actions", () => {
    expect(describeEvent({ ...base, action: "space.restarted", outcome: "denied" }, resolve)).toBe(
      "Priya Shah restarted the space (refused)",
    );
    expect(describeEvent({ ...base, action: "model.removed", target: undefined }, resolve)).toBe(
      "Priya Shah model removed",
    );
    expect(describeEvent({ ...base, actor: { type: "person", id: "usr_x" } }, resolve)).toMatch(/^Someone /);
  });
});
