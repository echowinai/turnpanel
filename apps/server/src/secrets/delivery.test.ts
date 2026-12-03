import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { Database } from "../storage/database.js";
import { MemoryAudit, seedPeople } from "../testing/fakes.js";
import { SecretDelivery } from "./delivery.js";
import { PersonSecrets } from "./person-secrets.js";
import { createRedactor } from "./redact.js";
import { SpaceSecrets } from "./store.js";
import { loadOrCreateWorkspaceDataKey } from "./workspace-key.js";
import { WorkspaceSecrets } from "./workspace-secrets.js";

const SPACE = "spc_alpha";
const nodeKey = randomBytes(32);

let space: Database;
let cluster: Database;
let audit: MemoryAudit;
let stores: SpaceSecrets;
let workspace: WorkspaceSecrets;
let delivery: SecretDelivery;

beforeEach(() => {
  space = Database.openMemory("space");
  cluster = Database.openMemory("cluster");
  cluster.run(
    "insert into nodes (id, name, public_key, cert_fingerprint, platform, arch, joined_at) values (?, ?, ?, ?, ?, ?, ?)",
    ["node_a", "Studio", "pk", "fp", "darwin", "arm64", "2026-03-01T09:00:00.000Z"],
  );
  workspace = new WorkspaceSecrets(cluster, loadOrCreateWorkspaceDataKey(cluster, "node_a", nodeKey));
  stores = new SpaceSecrets(() => space, nodeKey);
  audit = new MemoryAudit();
  delivery = new SecretDelivery({ stores, workspace, nodeKey, audit });
});

const put = (
  name: string,
  scope: "space" | "person",
  userId: string | null,
  binding: Parameters<ReturnType<SpaceSecrets["secrets"]>["put"]>[0]["binding"],
  value: string,
) => stores.secrets(SPACE).put({ name, scope, userId, binding, value, by: "usr_sam" });

describe("organization data key", () => {
  it("is made once and read back by the same node", () => {
    const again = loadOrCreateWorkspaceDataKey(cluster, "node_a", nodeKey);
    workspace.put({ name: "smtp", value: "hunter2-example", by: null });
    const reopened = new WorkspaceSecrets(cluster, again);
    expect(reopened.reveal("smtp")).toBe("hunter2-example");
    expect(() => loadOrCreateWorkspaceDataKey(cluster, "node_a", randomBytes(32))).toThrow();
  });

  it("refuses to invent a second key for a node that joined later", () => {
    cluster.run(
      "insert into nodes (id, name, public_key, cert_fingerprint, platform, arch, joined_at) values (?, ?, ?, ?, ?, ?, ?)",
      ["node_b", "Rack", "pk2", "fp2", "linux", "x64", "2026-03-02T09:00:00.000Z"],
    );
    expect(() => loadOrCreateWorkspaceDataKey(cluster, "node_b", randomBytes(32))).toThrow(/data key/);
  });
});

describe("secret delivery", () => {
  it("puts a person's secret for every space between theirs in the space and the space's", () => {
    seedPeople(cluster, ["usr_sam", "usr_priya"]);
    const person = new PersonSecrets(cluster, loadOrCreateWorkspaceDataKey(cluster, "node_a", nodeKey));
    const withPerson = new SecretDelivery({ stores, workspace, person, nodeKey, audit });
    const proxy = { mode: "proxy" as const, hosts: ["api.example.org"], placeholderEnv: "EXAMPLE_KEY" };
    put("EXAMPLE_KEY", "space", null, proxy, "space-value-123");
    person.put({ personId: "usr_priya", name: "EXAMPLE_KEY", value: "everywhere-value-123", binding: proxy });
    const priya = withPerson.deliver({ spaceId: SPACE, ownerId: "usr_priya", jobId: "job_1" });
    expect(priya.proxy.map((p) => p.value)).toEqual(["everywhere-value-123"]);
    expect(priya.env.EXAMPLE_KEY).toMatch(/^tp_ph_/);
    expect(audit.events.at(-1)?.details).toMatchObject({ scope: "personal_workspace" });
    // Nobody else's jobs get it.
    expect(withPerson.deliver({ spaceId: SPACE, ownerId: "usr_sam" }).proxy.map((p) => p.value)).toEqual([
      "space-value-123",
    ]);
    // Theirs in the space still wins.
    put("EXAMPLE_KEY", "person", "usr_priya", proxy, "space-personal-123");
    expect(withPerson.deliver({ spaceId: SPACE, ownerId: "usr_priya" }).proxy.map((p) => p.value)).toEqual([
      "space-personal-123",
    ]);
    // The status check of an API-key harness sees the variable, never the value.
    const env = withPerson.keyEnv(SPACE, "usr_priya");
    expect(Object.keys(env)).toEqual(["EXAMPLE_KEY"]);
    expect(JSON.stringify(env)).not.toContain("value-123");
  });

  it("only offers organization secrets that were made available to the space", () => {
    workspace.put({
      name: "ELSEWHERE",
      value: "other-space-value",
      binding: { mode: "env", env: "E" },
      spaceIds: ["spc_beta"],
      by: null,
    });
    workspace.put({ name: "smtp", value: "smtp-password-xyz", by: null });
    const out = delivery.deliver({ spaceId: SPACE, ownerId: "usr_sam", jobId: "job_1" });
    expect(out.env.E).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain("smtp-password-xyz");
  });

  it("delivers env, file and proxy modes, and keeps broker secrets out", () => {
    put("TOKEN", "space", null, { mode: "env", env: "API_TOKEN" }, "token-value-abc");
    put("KEYFILE", "space", null, { mode: "file", path: "/home/m-abc/.config/key.pem" }, "pem-contents-abc");
    put(
      "OPENAI",
      "space",
      null,
      { mode: "proxy", hosts: ["api.example.org"], placeholderEnv: "OPENAI_API_KEY" },
      "sk-example-value",
    );
    put("SMTP", "space", null, { mode: "broker" }, "broker-only-value");
    stores.vars(SPACE).put({ name: "REGION", value: "eu-west", scope: "space", userId: null });

    const out = delivery.deliver({ spaceId: SPACE, ownerId: "usr_sam", jobId: "job_1" });
    expect(out.env.API_TOKEN).toBe("token-value-abc");
    expect(out.env.REGION).toBe("eu-west");
    expect(out.files).toEqual([
      { path: "/home/m-abc/.config/key.pem", content: "pem-contents-abc", mode: 0o600 },
    ]);
    const proxied = out.proxy[0];
    expect(proxied?.hosts).toEqual(["api.example.org"]);
    expect(proxied?.placeholder).toMatch(/^tp_ph_[0-9a-f]{40}$/);
    expect(out.env.OPENAI_API_KEY).toBe(proxied?.placeholder);
    expect(JSON.stringify(out.env)).not.toContain("sk-example-value");
    expect(out.redact.map((r) => r.name).sort()).toEqual(["KEYFILE", "OPENAI", "TOKEN"]);
    expect(createRedactor(out.redact).redactText("curl -H sk-example-value").text).toContain("secret:OPENAI");
  });

  it("keeps a placeholder stable per secret and space across replacement, and distinct otherwise", () => {
    const binding = { mode: "proxy" as const, hosts: ["api.example.org"], placeholderEnv: "KEY" };
    const { row } = put("API", "space", null, binding, "value-one-123");
    const first = delivery.deliver({ spaceId: SPACE, ownerId: "usr_sam" }).proxy[0]?.placeholder;
    put("API", "space", null, binding, "value-two-456");
    expect(delivery.deliver({ spaceId: SPACE, ownerId: "usr_sam" }).proxy[0]?.placeholder).toBe(first);
    expect(delivery.placeholderFor("spc_beta", row.id)).not.toBe(first);
    expect(
      new SecretDelivery({ stores, nodeKey: randomBytes(32), audit }).placeholderFor(SPACE, row.id),
    ).not.toBe(first);
  });

  it("records secret.delivered by name and mode, and updates last use", () => {
    const { row } = put("TOKEN", "space", null, { mode: "env", env: "API_TOKEN" }, "token-value-abc");
    expect(row.lastUsedAt).toBeNull();
    delivery.deliver({ spaceId: SPACE, ownerId: "usr_sam", runId: "run_9" });
    expect(audit.events).toHaveLength(1);
    expect(audit.events[0]).toMatchObject({
      action: "secret.delivered",
      actor: { type: "run", id: "run_9", person: "usr_sam" },
      target: { type: "secret", name: "TOKEN", space: SPACE },
      details: { mode: "env", scope: "space" },
    });
    expect(JSON.stringify(audit.events)).not.toContain("token-value-abc");
    expect(stores.secrets(SPACE).get(row.id)?.lastUsedAt).not.toBeNull();
  });

  it("gives a person's terminal the same variables and secrets, recorded as delivered to the terminal", () => {
    put("TOKEN", "space", null, { mode: "env", env: "API_TOKEN" }, "token-value-abc");
    stores.vars(SPACE).put({ name: "REGION", value: "eu-west", scope: "space", userId: null });
    const job = delivery.deliver({ spaceId: SPACE, ownerId: "usr_sam", jobId: "job_1" });
    const terminal = delivery.deliver({ spaceId: SPACE, ownerId: "usr_sam", terminalId: "term_1" });
    expect(terminal.env).toEqual(job.env);
    expect(terminal.env).toMatchObject({ API_TOKEN: "token-value-abc", REGION: "eu-west" });
    expect(audit.events.at(-1)).toMatchObject({
      action: "secret.delivered",
      actor: { type: "person", id: "usr_sam", via: "session" },
      details: { mode: "env", scope: "space", to: "terminal" },
    });
    expect(JSON.stringify(audit.events)).not.toContain("token-value-abc");
  });
});

it("native GitHub lookup follows the common precedence and sees rotation and deletion immediately", () => {
  put("GH_TOKEN", "space", null, { mode: "env", env: "GH_TOKEN" }, "fictional-space-token");
  const first = put(
    "GH_TOKEN",
    "person",
    "usr_priya",
    { mode: "env", env: "GH_TOKEN" },
    "fictional-person-token",
  );
  expect(delivery.githubToken(SPACE, "usr_priya")?.value).toBe("fictional-person-token");
  expect(delivery.githubToken(SPACE, "usr_sam")?.value).toBe("fictional-space-token");
  put("GH_TOKEN", "person", "usr_priya", { mode: "env", env: "GH_TOKEN" }, "fictional-rotated-token");
  expect(delivery.githubToken(SPACE, "usr_priya")?.value).toBe("fictional-rotated-token");
  stores.secrets(SPACE).delete(first.row.id);
  expect(delivery.githubToken(SPACE, "usr_priya")?.value).toBe("fictional-space-token");
});
