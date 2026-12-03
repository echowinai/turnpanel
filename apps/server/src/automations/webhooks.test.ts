import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../http/app.js";
import { type Harness, setup } from "./test-kit.js";
import { mountWebhooks, type WebhookDeps } from "./webhooks.js";

let h: Harness;
afterEach(async () => {
  if (!h) return;
  for (let i = 0; i < 3; i++) {
    for (const p of h.launcher.processes) p.exit(0);
    await new Promise((r) => setTimeout(r, 10));
  }
  await h.svc.stop();
  h.close();
});

const HOOK = `name = "Hook"\n[trigger]\nwebhook = true\n[action]\ntype = "program"\nprogram = "handle"\n[run]\noverlap = "parallel"\n`;

function build(opts: Partial<WebhookDeps> = {}) {
  h = setup();
  h.write("hook.toml", HOOK);
  h.svc.sync();
  const view = h.svc.list()[0];
  if (!view) throw new Error("no automation");
  const secret = h.svc.rotateSecret(view.id);
  const app = new Hono<AppEnv>();
  mountWebhooks(app, {
    automations: (id) => (id === "spc_alpha" ? h.svc : undefined),
    audit: h.audit,
    ...opts,
  });
  const call = (body: string | Uint8Array, headers: Record<string, string> = {}, path = secret.path) =>
    app.request(path, { method: "POST", body, headers });
  return { app, call, secret, id: view.id };
}

const sign = (key: string, body: string) => `sha256=${createHmac("sha256", key).update(body).digest("hex")}`;

describe("webhooks", () => {
  it("gives the run the body as a file, under a bearer secret", async () => {
    const { call, secret } = build();
    const res = await call('{"order":42}', {
      authorization: `Bearer ${secret.secret}`,
      "content-type": "application/json; charset=utf-8",
    });
    expect(res.status).toBe(202);
    const { runId, status } = (await res.json()) as { runId: string; status: string };
    expect(status).toBe("running");
    await vi.waitFor(() => expect(h.launcher.processes).toHaveLength(1));
    expect(h.launcher.last.env).toMatchObject({
      TURNPANEL_TRIGGER: "webhook",
      TURNPANEL_PAYLOAD: `/space/.runs/${runId}/payload`,
      TURNPANEL_PAYLOAD_TYPE: "application/json",
    });
    expect(readFileSync(`${h.dir}/folder/.runs/${runId}/payload`, "utf8")).toBe('{"order":42}');
  });

  it("accepts an HMAC of the body keyed with the secret, in either header", async () => {
    const { call, secret } = build();
    const one = '{"ok":1}';
    const two = '{"ok":2}';
    expect((await call(one, { "x-turnpanel-signature": sign(secret.secret, one) })).status).toBe(202);
    expect((await call(two, { "x-hub-signature-256": sign(secret.secret, two) })).status).toBe(202);
  });

  it("refuses a wrong secret, a wrong signature, a signature over other bytes, and no credential, all alike", async () => {
    const { call, secret } = build();
    const body = "hello";
    const answers = await Promise.all([
      call(body, { authorization: "Bearer tp_hook_wrong" }),
      call(body, { "x-turnpanel-signature": sign("wrong-key", body) }),
      call(body, { "x-turnpanel-signature": sign(secret.secret, "other bytes") }),
      // The stored hash is not the signing key: only the secret is.
      call(body, {
        "x-turnpanel-signature": sign(createHash("sha256").update(secret.secret).digest("hex"), body),
      }),
      call(body, {}),
      call(body, { "x-turnpanel-signature": "sha256=nothex" }),
      call(body, { authorization: `Bearer ${secret.secret}` }, "/hooks/spc_alpha/aut_unknown"),
      call(body, { authorization: `Bearer ${secret.secret}` }, "/hooks/spc_other/aut_x"),
    ]);
    expect(answers.map((r) => r.status)).toEqual([401, 401, 401, 401, 401, 401, 401, 401]);
    const bodies = await Promise.all(answers.map((r) => r.text()));
    expect(new Set(bodies).size).toBe(1);
    expect(h.launcher.processes).toHaveLength(0);
  });

  it("a rotated secret ends the old one", async () => {
    const { call, secret, id } = build();
    const fresh = h.svc.rotateSecret(id);
    expect((await call("x", { authorization: `Bearer ${secret.secret}` })).status).toBe(401);
    expect((await call("y", { authorization: `Bearer ${fresh.secret}` })).status).toBe(202);
  });

  it("stores the secret only encrypted, beside the hash bearer tokens are compared with", () => {
    const { secret, id } = build();
    const row = h.svc.store.get(id);
    expect(row?.webhook_secret_hash).toBe(createHash("sha256").update(secret.secret).digest("hex"));
    expect(Buffer.from(row?.webhook_secret_ciphertext ?? []).toString("latin1")).not.toContain(secret.secret);
  });

  it("limits the body size, by header and by what actually arrives", async () => {
    const { call, secret } = build({ maxBodyBytes: 16 });
    const auth = { authorization: `Bearer ${secret.secret}` };
    expect((await call("x".repeat(16), auth)).status).toBe(202);
    const declared = await call("x".repeat(17), { ...auth, "content-length": "17" });
    expect(declared.status).toBe(413);
    // A sender that lies about its length is stopped as it streams.
    const lying = await call("x".repeat(100), { ...auth, "content-length": "5" });
    expect(lying.status).toBe(413);
    expect(((await lying.json()) as { code: string }).code).toBe("quota_exceeded");
  });

  it("rate limits each automation with 429 and a retry time", async () => {
    let now = 1_000_000;
    const { call, secret } = build({ callsPerMinute: 3, now: () => now });
    const auth = { authorization: `Bearer ${secret.secret}` };
    for (let i = 0; i < 3; i++) expect((await call(`x${i}`, auth)).status).toBe(202);
    const limited = await call("x3", auth);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    now += 61_000;
    expect((await call("x4", auth)).status).toBe(202);
  });

  it("audits every call without the payload", async () => {
    const { call, secret, id } = build();
    await call("a very private payload", {
      authorization: `Bearer ${secret.secret}`,
      "content-type": "text/plain",
    });
    await call("another private payload", { authorization: "Bearer nope" });
    const calls = h.audit.events.filter((e) => e.action === "webhook.called");
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      outcome: "success",
      target: { type: "automation", id, space: "spc_alpha" },
      details: { bytes: 22, contentType: "text/plain", status: "running" },
    });
    expect(calls[1]).toMatchObject({ outcome: "denied", reason: "bad_secret" });
    expect(JSON.stringify(h.audit.events)).not.toContain("private payload");
  });

  it("answers 409 when the secret is right but the automation can't run", async () => {
    const { call, secret, id } = build();
    h.svc.setEnabled(id, false);
    const res = await call("x", { authorization: `Bearer ${secret.secret}` });
    expect(res.status).toBe(409);
    expect(await res.text()).toMatch(/switched off/);
    expect(h.audit.events.at(-1)).toMatchObject({
      action: "webhook.called",
      outcome: "failure",
      reason: "not_run",
    });
  });

  it("is not a webhook unless the file says so", async () => {
    const { call, secret, id } = build();
    h.svc.update(id, { trigger: { every: "1h" } });
    expect((await call("x", { authorization: `Bearer ${secret.secret}` })).status).toBe(401);
  });
});

/** A sender that signs its own way: an HMAC-SHA1 of the body, base64, in its own header, with its own key. */
const SENDER = `name = "Helpdesk"
[trigger]
webhook = true
[trigger.verify]
kind = "hmac"
header = "X-Desk-Signature"
algorithm = "sha1"
encoding = "base64"
[action]
type = "program"
program = "handle"
[run]
overlap = "parallel"
`;

function buildWith(toml: string, sender = "desk-key-123") {
  h = setup();
  h.write("hook.toml", toml);
  h.svc.sync();
  const view = h.svc.list()[0];
  if (!view) throw new Error(`no automation: ${JSON.stringify(h.svc.list())}`);
  const { path } = h.svc.setWebhookSecret(view.id, sender);
  const app = new Hono<AppEnv>();
  mountWebhooks(app, { automations: (id) => (id === "spc_alpha" ? h.svc : undefined), audit: h.audit });
  const call = (body: string, headers: Record<string, string> = {}) =>
    app.request(path, { method: "POST", body, headers });
  return { call, id: view.id };
}

const hmac = (algo: string, key: string, body: string, enc: "hex" | "base64") =>
  createHmac(algo, key).update(body).digest(enc);

describe("webhook sender checks", () => {
  it("accepts the sender's own signature and refuses everything else, TurnPanel's headers included", async () => {
    const { call } = buildWith(SENDER);
    const body = '{"id":7}';
    const good = await call(body, { "x-desk-signature": hmac("sha1", "desk-key-123", body, "base64") });
    expect(good.status).toBe(202);
    const answers = await Promise.all([
      call(body, { "x-desk-signature": hmac("sha1", "wrong-key", body, "base64") }),
      call(body, { "x-desk-signature": hmac("sha256", "desk-key-123", body, "base64") }),
      call(body, { "x-desk-signature": hmac("sha1", "desk-key-123", body, "hex") }),
      call(body, { "x-desk-signature": hmac("sha1", "desk-key-123", "other", "base64") }),
      call(body, { "x-other": hmac("sha1", "desk-key-123", body, "base64") }),
      // The way for senders with no way of their own is off once the file names one.
      call(body, { authorization: "Bearer desk-key-123" }),
      call(body, { "x-turnpanel-signature": `sha256=${hmac("sha256", "desk-key-123", body, "hex")}` }),
      call(body, {}),
    ]);
    expect(answers.map((r) => r.status)).toEqual([401, 401, 401, 401, 401, 401, 401, 401]);
  });

  it("checks a hex digest after a prefix in any case, and a plain token after one", async () => {
    const hex = buildWith(
      SENDER.replace(
        'algorithm = "sha1"\nencoding = "base64"',
        'algorithm = "sha512"\nencoding = "hex"\nprefix = "sha512="',
      ),
    );
    const body = "payload";
    const digest = hmac("sha512", "desk-key-123", body, "hex");
    expect((await hex.call(body, { "x-desk-signature": `SHA512=${digest.toUpperCase()}` })).status).toBe(202);
    expect((await hex.call(body, { "x-desk-signature": digest })).status).toBe(401);
    await h.svc.stop();
    h.close();

    const token = buildWith(
      SENDER.replace('kind = "hmac"', 'kind = "token"')
        .replace('algorithm = "sha1"\nencoding = "base64"', 'prefix = "Token"')
        .replace("X-Desk-Signature", "Authorization"),
    );
    expect((await token.call("a", { authorization: "Token desk-key-123" })).status).toBe(202);
    expect((await token.call("b", { authorization: "token  desk-key-123 " })).status).toBe(202);
    expect((await token.call("c", { authorization: "Token desk-key-12" })).status).toBe(401);
    expect((await token.call("d", { authorization: "desk-key-123" })).status).toBe(401);
    await h.svc.stop();
    h.close();

    // A prefix written with stray spaces still matches what the sender sends.
    const spaced = buildWith(
      SENDER.replace('encoding = "base64"', 'encoding = "base64"\nprefix = " sha1= "'),
    );
    expect(
      (await spaced.call("e", { "x-desk-signature": `sha1=${hmac("sha1", "desk-key-123", "e", "base64")}` }))
        .status,
    ).toBe(202);
  });

  it("refuses every call until a secret is set", async () => {
    h = setup();
    h.write("hook.toml", SENDER);
    h.svc.sync();
    const view = h.svc.list()[0];
    if (!view) throw new Error("no automation");
    const app = new Hono<AppEnv>();
    mountWebhooks(app, { automations: () => h.svc, audit: h.audit });
    const res = await app.request(`/hooks/spc_alpha/${view.id}`, {
      method: "POST",
      body: "x",
      headers: { "x-desk-signature": hmac("sha1", "", "x", "base64") },
    });
    expect(res.status).toBe(401);
  });

  it("rejects verify and group_by without a webhook, and group_by on a program or a fixed job", () => {
    h = setup();
    h.write("a.toml", SENDER.replace("webhook = true", 'every = "1h"'));
    h.write("b.toml", HOOK.replace("webhook = true", 'webhook = true\ngroup_by = "id"'));
    h.write(
      "c.toml",
      `name = "C"\n[trigger]\nwebhook = true\ngroup_by = "id"\n[action]\ntype = "job"\njob_id = "job_x"\ninstruction = "Hi."\n`,
    );
    h.write(
      "d.toml",
      `name = "D"\n[trigger]\nwebhook = true\ngroup_by = "id"\n[action]\ntype = "job"\ntemporary = true\ninstruction = "Hi."\n`,
    );
    h.svc.sync();
    const errors = h.svc.list().map((a) => [a.file, a.status, a.statusReason]);
    expect(errors).toEqual([
      ["a.toml", "invalid", expect.stringContaining("only go with trigger.webhook")],
      ["b.toml", "invalid", expect.stringContaining("needs a job action")],
      ["c.toml", "invalid", expect.stringContaining("can't be combined")],
      ["d.toml", "invalid", expect.stringContaining("can't be combined")],
    ]);
  });
});

describe("webhook deliveries", () => {
  const withTrigger = (lines: string) => HOOK.replace("webhook = true", `webhook = true\n${lines}`);

  function buildHook(toml: string) {
    h = setup();
    h.write("hook.toml", toml);
    h.svc.sync();
    const view = h.svc.list()[0];
    if (!view) throw new Error(`no automation: ${JSON.stringify(h.svc.list())}`);
    const secret = h.svc.rotateSecret(view.id);
    const app = new Hono<AppEnv>();
    mountWebhooks(app, { automations: () => h.svc, audit: h.audit });
    const call = (body: string, headers: Record<string, string> = {}) =>
      app.request(secret.path, {
        method: "POST",
        body,
        headers: { authorization: `Bearer ${secret.secret}`, ...headers },
      });
    return { call, id: view.id };
  }

  /** Lets the programs runs started end, so more can start (the space runs two at once). */
  const exitAll = async () => {
    for (const p of h.launcher.processes) p.exit(0);
    await h.svc.idle();
  };

  it("runs every call, identical ones too, unless it repeats an Idempotency-Key from the last day", async () => {
    const { call } = buildHook(HOOK);
    expect((await call("")).status).toBe(202);
    await exitAll();
    expect((await call("")).status).toBe(202);
    await exitAll();

    const first = await call("a", { "idempotency-key": "evt-1" });
    expect(first.status).toBe(202);
    const { runId } = (await first.json()) as { runId: string };
    // A different body under the same key is the same delivery, retried.
    const again = await call("b", { "idempotency-key": "evt-1" });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ runId, status: "duplicate" });
    await exitAll();
    h.clock.advance(24 * 60 * 60_000 + 1);
    expect((await call("b", { "idempotency-key": "evt-1" })).status).toBe(202);
    expect(h.svc.runs({ includeOutput: false, limit: 20 }).items).toHaveLength(4);
  });

  it("with dedupe_body drops a body repeated within ten minutes, and with dedupe_header names deliveries by it", async () => {
    const { call } = buildHook(withTrigger('dedupe_body = true\ndedupe_header = "X-Delivery"'));
    expect((await call("ticket 1")).status).toBe(202);
    expect((await call("ticket 1")).status).toBe(200);
    expect((await call("x", { "x-delivery": "d-1" })).status).toBe(202);
    expect((await call("y", { "x-delivery": "d-1" })).status).toBe(200);
    await exitAll();
    h.clock.advance(11 * 60_000);
    expect((await call("ticket 1")).status).toBe(202);
    expect((await call("z", { "x-delivery": "d-1" })).status).toBe(200);
    expect(h.audit.events.filter((e) => e.reason === "duplicate")).toHaveLength(3);
  });

  it("lets a call be delivered again when it didn't run, or its run didn't succeed", async () => {
    const { call, id } = buildHook(withTrigger("dedupe_body = true"));
    h.svc.setEnabled(id, false);
    expect((await call("x")).status).toBe(409);
    h.svc.setEnabled(id, true);
    expect((await call("x")).status).toBe(202);
    expect((await call("x")).status).toBe(200);
    await vi.waitFor(() => expect(h.launcher.processes).toHaveLength(1));
    h.launcher.last.exit(1);
    await h.svc.idle();
    // The run failed: the sender's redelivery runs it again.
    expect((await call("x")).status).toBe(202);
  });

  it("keeps the newest deliveries when an automation has more than it keeps", () => {
    const { id } = buildHook(HOOK);
    const at = (minute: number) => new Date(Date.UTC(2026, 5, 1, 12, minute)).toISOString();
    const day = (minute: number) => new Date(Date.UTC(2026, 5, 2, 12, minute)).toISOString();
    h.svc.store.rememberDelivery(id, { key: "id:a", runId: "run_a", at: at(0), expiresAt: day(0), keep: 2 });
    h.svc.store.rememberDelivery(id, { key: "id:b", runId: "run_b", at: at(1), expiresAt: day(1), keep: 2 });
    // The newest is kept though it expires first.
    h.svc.store.rememberDelivery(id, {
      key: "body:c",
      runId: "run_c",
      at: at(2),
      expiresAt: at(12),
      keep: 2,
    });
    expect(h.svc.store.delivery(id, "body:c", at(3))).toEqual({ runId: "run_c" });
    expect(h.svc.store.delivery(id, "id:b", at(3))).toEqual({ runId: "run_b" });
    expect(h.svc.store.delivery(id, "id:a", at(3))).toBeUndefined();
  });
});
