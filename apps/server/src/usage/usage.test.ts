import { performance } from "node:perf_hooks";
import { type JobEventDraft, type UsageQuery, usageQueryInput } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { PiEventMapper } from "../harnesses/pi/map-events.js";
import { JobEventStore } from "../jobs/event-store.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { UsageLedger } from "./ledger.js";
import { estimate, UsagePrices } from "./prices.js";
import { mergeUsage, queryUsage, spaceTokenTotals } from "./query.js";

const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
const open = (kind: "space" | "cluster") => {
  const db = Database.openMemory(kind);
  databases.push(db);
  return db;
};
function fixture() {
  const db = open("space"),
    cluster = open("cluster");
  const prices = new UsagePrices(cluster);
  prices.add({
    model: "demo",
    speed: "standard",
    effectiveAt: "2026-01-01T00:00:00.000Z",
    rates: {
      input: 2,
      cacheRead: 0.2,
      cacheWrite: 2.5,
      cacheWrite5m: 2.5,
      cacheWrite1h: 4,
      output: 8,
      toolCalls: 0.01,
      webSearchCalls: 0.02,
    },
  });
  for (const [job, user, model] of [
    ["job_a", "usr_sam", "demo"],
    ["job_b", "usr_lee", "demo"],
    ["job_c", "usr_sam", "unpriced"],
  ] as const)
    db.run(
      "insert into jobs(id,harness,owner_id,model,created_by,status,created_at,updated_at) values(?,?,?,?,?,'idle','2026-01-01','2026-01-01')",
      [job, "pi", user, model, JSON.stringify({ type: "person", id: user })],
    );
  const env = {
    org: "org_demo",
    price: (model: string, speed: "standard" | "fast" | "premium", at: string) => prices.at(model, speed, at),
    account: () => "acct_demo",
  };
  let at = "2026-02-10T12:30:00.000Z";
  const store = new JobEventStore(db, "spc_demo", new Hub(), () => new Date(at), undefined, env);
  const ledger = new UsageLedger(db, "spc_demo", env);
  const query: UsageQuery = usageQueryInput.parse({
    from: "2026-02-01T00:00:00.000Z",
    to: "2026-03-01T00:00:00.000Z",
  });
  const usage: JobEventDraft = {
    kind: "usage",
    turnId: "trn_a",
    data: {
      inputTokens: 1000,
      cachedInputTokens: 4000,
      cacheWrite5mTokens: 100,
      outputTokens: 500,
      reasoningTokens: 200,
      toolCalls: 1,
      webSearchCalls: 1,
      source: "harness",
    },
  };
  return {
    db,
    prices,
    store,
    ledger,
    query,
    usage,
    time: (value: string) => {
      at = value;
    },
  };
}
describe("usage observability", () => {
  it("keeps the Director space total across jobs, month boundaries and ledger replay", () => {
    const { db, store, ledger, usage, time, query } = fixture();
    const month = new Date(query.from);
    time("2026-01-31T23:59:59.000Z");
    store.append("job_a", [usage]);
    time(query.from);
    const [event] = store.append("job_c", [usage]);
    if (event) ledger.record(event);
    expect(spaceTokenTotals(db, month)).toEqual({ monthTokens: 5600, totalTokens: 11200, partial: true });
    db.run("update usage_backfill set complete=1");
    expect(spaceTokenTotals(db, month)).toEqual({
      monthTokens: queryUsage(db, query).totals.tokens,
      totalTokens: 11200,
      partial: false,
    });
  });
  it("atomically records disjoint tokens, freezes cost and computes cache savings", () => {
    const { db, store, ledger, query, usage } = fixture();
    const [event] = store.append("job_a", [usage]);
    if (event) ledger.record(event);
    const r = queryUsage(db, query);
    // 1000*2/M + 4000*.2/M + 100*2.5/M + 500*8/M + .01 + .02
    expect(r.totals.cost).toBeCloseTo(0.03705, 10);
    expect(r.totals.savings).toBeCloseTo(0.0072, 10);
    expect(r.totals.tokens).toBe(5600);
    expect(r.totals.cacheHitRate).toBeCloseTo((4000 / 5100) * 100, 10);
    expect(r.totals.reasoning).toBe(200);
    expect(r.totals.calls).toBe(1);
    expect(db.get<{ n: number }>("select count(*) n from usage_records")?.n).toBe(1);
    const record = db.get<{ price: string }>("select price from usage_records");
    expect(JSON.parse(record?.price ?? "{}").effectiveAt).toBe("2026-01-01T00:00:00.000Z");
    expect(() =>
      store.append("job_a", [{ ...usage, data: { source: "harness", inputTokens: -1 } }]),
    ).toThrow();
    expect(store.lastSeq("job_a")).toBe(1);
  });
  it("versions prices without repricing historical rollups and applies speed-specific rates", () => {
    const { db, prices, store, query, usage, time } = fixture();
    store.append("job_a", [usage]);
    prices.add({
      model: "demo",
      speed: "standard",
      effectiveAt: "2026-02-11T00:00:00.000Z",
      rates: { input: 20, output: 80 },
    });
    expect(queryUsage(db, query).totals.cost).toBeCloseTo(0.03705, 10);
    expect(() =>
      prices.add({
        model: "demo",
        speed: "standard",
        effectiveAt: "2026-02-11T00:00:00.000Z",
        rates: { input: 1 },
      }),
    ).toThrow(/already exists/);
    prices.add({
      model: "demo",
      speed: "fast",
      effectiveAt: "2026-02-11T00:00:00.000Z",
      rates: { input: 40, output: 160 },
    });
    time("2026-02-12T09:10:00.000Z");
    store.append("job_a", [
      { kind: "usage", data: { source: "harness", speed: "fast", inputTokens: 1000, outputTokens: 1000 } },
    ]);
    expect(queryUsage(db, query).totals.cost).toBeCloseTo(0.23705, 10);
  });
  it("prices Pi's bare model ID with its configured custom provider identity", () => {
    const { db, store, prices, query } = fixture();
    db.run("update jobs set model='fictional/demo' where id='job_a'");
    prices.add({
      model: "fictional/demo",
      speed: "standard",
      effectiveAt: "2026-01-01T00:00:00.000Z",
      rates: { input: 20, output: 80 },
    });
    const mapper = new PiEventMapper();
    mapper.beginTurn("trn_custom");
    const mapped = mapper.map({
      type: "message_end",
      message: {
        role: "assistant",
        model: "demo",
        provider: "fictional",
        content: [],
        usage: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 },
      },
    });
    store.append("job_a", mapped.drafts);
    const result = queryUsage(db, query);
    expect(result.breakdown[0]?.key).toBe("fictional/demo");
    expect(result.totals.cost).toBeCloseTo(0.1, 12);
    expect(result.totals.unpriced).toBe(0);
  });

  it("retains cost-only and partial reported costs with a known price without double counting", () => {
    const { db, store, query } = fixture();
    store.append("job_a", [
      { kind: "usage", data: { source: "harness", costUsd: 2 } },
      { kind: "usage", data: { source: "harness", inputTokens: 1000, costUsd: 3 } },
    ]);
    const result = queryUsage(db, query);
    expect(result.totals.cost).toBe(5);
    expect(result.types.find((r) => r.key === "reported")?.metrics.cost).toBe(5);
    expect(result.types.find((r) => r.key === "input")?.metrics.cost).toBe(0);
    expect(result.totals.gaps).toBe(2);
  });

  it("backfills model state in sequence across harness switches and later model changes", () => {
    const { db, store, ledger, query, prices } = fixture();
    for (const [model, rate] of [
      ["second-model", 4],
      ["third-model", 8],
    ] as const)
      prices.add({
        model,
        speed: "standard",
        effectiveAt: "2026-01-01T00:00:00.000Z",
        rates: { input: rate, output: rate * 4 },
      });
    const usage: JobEventDraft = {
      kind: "usage",
      data: { source: "harness", inputTokens: 1000, outputTokens: 1000 },
    };
    store.append("job_a", [
      {
        kind: "job.created",
        data: { harness: "pi", model: "demo", createdBy: { type: "person", id: "usr_sam" } },
      },
      usage,
      {
        kind: "job.harness",
        data: {
          from: "pi",
          to: "codex",
          label: "Codex",
          model: "second-model",
          permissionMode: "never",
          by: { type: "person", id: "usr_sam" },
        },
      },
      usage,
      {
        kind: "job.model",
        data: { from: "second-model", to: "third-model", by: { type: "person", id: "usr_sam" } },
      },
      usage,
    ]);
    db.run("update jobs set harness='codex',model='third-model' where id='job_a'");
    db.run("delete from usage_records");
    db.run("delete from usage_rollups");
    ledger.backfillBatch();
    const result = queryUsage(db, query);
    expect(result.breakdown.find((r) => r.key === "demo")?.metrics.cost).toBeCloseTo(0.01, 12);
    expect(result.breakdown.find((r) => r.key === "second-model")?.metrics.cost).toBeCloseTo(0.02, 12);
    expect(result.breakdown.find((r) => r.key === "third-model")?.metrics.cost).toBeCloseTo(0.04, 12);
    expect(result.totals.cost).toBeCloseTo(0.07, 12);
  });

  it("keeps automatic price observations stable and preserves explicit overrides", () => {
    const { prices } = fixture();
    const input = {
      model: "catalogue-demo",
      speed: "standard" as const,
      effectiveAt: "2026-01-01T00:00:00.000Z",
      rates: { input: 2, output: 8, cacheRead: 0.2 },
    };
    prices.observe(input, "catalogue");
    prices.observe(
      { ...input, effectiveAt: "2026-02-01T00:00:00.000Z", rates: { cacheRead: 0.2, output: 8, input: 2 } },
      "catalogue",
    );
    expect(prices.at(input.model, "standard", "2026-02-02T00:00:00.000Z")?.effectiveAt).toBe(
      input.effectiveAt,
    );
    prices.add({ ...input, effectiveAt: "2026-02-03T00:00:00.000Z", rates: { input: 1, output: 4 } });
    prices.observe({ ...input, effectiveAt: "2026-02-04T00:00:00.000Z" }, "catalogue");
    prices.observe(
      { ...input, effectiveAt: "2026-02-04T00:00:00.000Z" },
      "custom",
      "2026-01-01T00:00:00.000Z",
    );
    expect(prices.at(input.model, "standard", "2026-02-05T00:00:00.000Z")?.rates.input).toBe(1);
    prices.observe(
      { ...input, effectiveAt: "2026-02-06T00:00:00.000Z" },
      "custom",
      "2026-02-06T00:00:00.000Z",
    );
    expect(prices.at(input.model, "standard", "2026-02-07T00:00:00.000Z")?.rates.input).toBe(2);
  });

  it("agrees across model, space, user, account, speed, job and token-type breakdowns", () => {
    const { db, store, query, usage } = fixture();
    store.append("job_a", [usage]);
    store.append("job_b", [usage]);
    for (const groupBy of [
      "model",
      "space",
      "user",
      "account",
      "speed",
      "job",
      "tokenType",
      "day",
      "week",
      "month",
      "app",
      "automation",
      "root",
      "subagent",
      "org",
    ] as const) {
      const r = queryUsage(db, { ...query, groupBy });
      expect(r.breakdown.reduce((n, b) => n + b.metrics.cost, 0)).toBeCloseTo(r.totals.cost, 12);
    }
    const result = queryUsage(db, {
      ...query,
      filters: { account: "acct_demo", user: "usr_sam", harness: "pi" },
    });
    expect(result.totals.jobs).toBe(1);
    expect(queryUsage(db, { ...query, filters: { model: "does-not-exist" } }).totals.cost).toBe(0);
    expect(queryUsage(db, { ...query, secondDimension: "user" }).details).toHaveLength(2);
  });
  it("expands Model to Token type and Token type to Model without losing cost or tokens", () => {
    const { db, store, prices, query, usage } = fixture();
    db.run("update jobs set model='second-demo' where id='job_c'");
    prices.add({
      model: "second-demo",
      speed: "standard",
      effectiveAt: "2026-01-01T00:00:00.000Z",
      rates: { input: 4, cacheRead: 0.4, cacheWrite5m: 5, output: 16, toolCalls: 0.01, webSearchCalls: 0.02 },
    });
    store.append("job_a", [usage]);
    store.append("job_c", [usage]);
    const byModel = queryUsage(db, { ...query, groupBy: "model", secondDimension: "tokenType" });
    for (const parent of byModel.breakdown) {
      const children = byModel.details.filter((r) => r.parent === parent.key);
      expect(children.map((r) => r.key)).toContain("input");
      expect(children.map((r) => r.key)).toContain("cacheRead");
      expect(children.map((r) => r.key)).not.toContain("reasoning");
      expect(children.reduce((n, r) => n + r.metrics.cost, 0)).toBeCloseTo(parent.metrics.cost, 12);
      expect(children.reduce((n, r) => n + r.metrics.tokens, 0)).toBe(parent.metrics.tokens);
    }
    const byType = queryUsage(db, { ...query, groupBy: "tokenType", secondDimension: "model" });
    for (const parent of byType.breakdown) {
      const children = byType.details.filter((r) => r.parent === parent.key);
      expect(children.reduce((n, r) => n + r.metrics.cost, 0)).toBeCloseTo(parent.metrics.cost, 12);
      expect(children.reduce((n, r) => n + r.metrics.tokens, 0)).toBe(parent.metrics.tokens);
    }
    expect(
      byType.details
        .filter((r) => r.parent === "input")
        .map((r) => r.key)
        .sort(),
    ).toEqual(["demo", "second-demo"]);
    expect(() =>
      usageQueryInput.parse({ ...query, groupBy: "tokenType", secondDimension: "tokenType" }),
    ).toThrow();
  });

  it("constrains member reads and does not return message contents", () => {
    const { db, store, query, usage } = fixture();
    store.append("job_a", [usage]);
    store.append("job_b", [usage]);
    expect(queryUsage(db, query, "usr_sam").totals.jobs).toBe(1);
    expect(queryUsage(db, { ...query, filters: { user: "usr_lee" } }, "usr_sam").totals.cost).toBe(0);
    store.append("job_a", [
      { kind: "message.assistant", data: { messageId: "msg_a", text: "private message" } },
    ]);
    expect(JSON.stringify(queryUsage(db, query))).not.toContain("private message");
  });
  it("marks unknown prices and turns missing token readings, and backfills in resumable batches", () => {
    const { db, store, ledger, query, usage } = fixture();
    store.append("job_c", [usage]);
    store.append("job_b", [{ kind: "turn.ended", turnId: "trn_empty", data: { outcome: "done" } }]);
    expect(queryUsage(db, query).totals.unpriced).toBe(1);
    expect(queryUsage(db, query).totals.gaps).toBe(1);
    // Simulate an existing event written before this projection existed.
    db.run("delete from usage_rollups");
    db.run("delete from usage_records");
    expect(ledger.backfillBatch(1)).toBe(false);
    expect(ledger.backfillBatch(1)).toBe(false);
    expect(ledger.backfillBatch(1)).toBe(true);
    expect(queryUsage(db, query).totals.gaps).toBe(1);
    expect(queryUsage(db, query).totals.calls).toBe(1);
    expect(queryUsage(db, query).backfillPending).toBe(false);
  });
  it("includes previous-period comparison and Other without losing cost", () => {
    const { db, store, query, usage, time } = fixture();
    store.append("job_a", [usage]);
    store.append("job_b", [usage]);
    time("2026-01-15T12:00:00.000Z");
    store.append("job_a", [usage]);
    const r = queryUsage(db, { ...query, groupBy: "user" });
    expect(r.previous.cost).toBeCloseTo(0.03705, 10);
    const merged = mergeUsage([r], { ...query, limit: 1 }, ["spc_offline"]);
    expect(merged.breakdown).toHaveLength(2);
    expect(merged.breakdown[1]?.name).toBe("Other");
    expect(merged.breakdown.reduce((n, r) => n + r.metrics.cost, 0)).toBeCloseTo(merged.totals.cost, 10);
    expect(merged.incompleteSpaces).toEqual(["spc_offline"]);
  });
  it("reads a 90-day million-call projection in under one second", () => {
    const { db, store, query, usage } = fixture();
    store.append("job_a", [usage]);
    const seed = db.get<Record<string, string | number>>("select * from usage_rollups");
    if (!seed) throw new Error("Missing rollup fixture");
    db.run("delete from usage_rollups");
    const columns = Object.keys(seed);
    const sql = `insert into usage_rollups(${columns.join(",")}) values(${columns.map(() => "?").join(",")})`;
    db.transaction(() => {
      for (let i = 0; i < 10000; i++) {
        const row: Record<string, string | number> = {
          ...seed,
          hour: new Date(Date.parse("2025-12-01T00:00:00.000Z") + (i % 90) * 86400000).toISOString(),
          dimension_key: String(i),
          job: `job_${i % 100}`,
          model: i % 2 ? "demo" : "second-demo",
        };
        for (const key of [
          "input",
          "cacheRead",
          "cacheWrite",
          "cacheWrite5m",
          "cacheWrite1h",
          "output",
          "reasoning",
          "toolCalls",
          "webSearchCalls",
          "cost",
          "savings",
          "calls",
        ])
          row[key as keyof typeof row] = Number(seed[key]) * 100;
        row.costs = JSON.stringify(
          Object.fromEntries(
            Object.entries(JSON.parse(String(seed.costs))).map(([k, v]) => [k, Number(v) * 100]),
          ),
        );
        db.run(
          sql,
          columns.map((key) => row[key] ?? ""),
        );
      }
    });
    const start = performance.now();
    const r = queryUsage(db, { ...query, from: "2025-12-01T00:00:00.000Z" });
    expect(r.totals.calls).toBe(1000000);
    expect(performance.now() - start).toBeLessThan(1000);
    const plan = db.all<{ detail: string }>(
      "explain query plan select * from usage_rollups where hour>=? and hour<?",
      [query.from, query.to],
    );
    expect(plan.some((p) => p.detail.includes("INDEX"))).toBe(true);
  });
  it("inherits automation and app attribution while keeping helpers and accounts distinct", () => {
    const { db, store, query, usage } = fixture();
    db.run("update jobs set created_by=?,origin=? where id='job_a'", [
      JSON.stringify({ type: "automation", id: "aut_demo" }),
      JSON.stringify({ kind: "app", appId: "app_demo" }),
    ]);
    db.run("update jobs set parent_job_id='job_a' where id='job_c'");
    store.append("job_c", [usage]);
    const result = queryUsage(db, {
      ...query,
      filters: { automation: "aut_demo", app: "app_demo", root: "job_a" },
      groupBy: "subagent",
    });
    expect(result.breakdown[0]?.key).toBe("job_c");
    expect(result.totals.calls).toBe(1);
  });

  it("keeps status filters current and partial readings visible", () => {
    const { db, store, query, usage } = fixture();
    store.append("job_a", [usage, { kind: "job.status", data: { status: "failed" } }]);
    expect(queryUsage(db, { ...query, filters: { status: "failed" } }).totals.calls).toBe(1);
    store.append("job_b", [
      { kind: "usage", turnId: "partial", data: { source: "harness", outputTokens: 7 } },
      { kind: "turn.ended", turnId: "partial", data: { outcome: "done" } },
    ]);
    expect(queryUsage(db, query).totals.gaps).toBe(1);
  });

  it("filters historical cost by current job status while retaining immutable usage snapshots", () => {
    const { db, store, query, usage } = fixture();
    store.append("job_a", [usage]);
    const cost = queryUsage(db, query).totals.cost;
    store.append("job_a", [{ kind: "job.status", data: { status: "failed" } }]);
    expect(queryUsage(db, { ...query, filters: { status: "failed" } }).totals.cost).toBe(cost);
    store.append("job_a", [{ kind: "job.status", data: { status: "running" } }]);
    expect(queryUsage(db, { ...query, filters: { status: "failed" } }).totals.cost).toBe(0);
    expect(queryUsage(db, { ...query, filters: { status: "running" } }).totals.cost).toBe(cost);
    expect(queryUsage(db, { ...query, groupBy: "status" }).breakdown[0]?.key).toBe("running");
    expect(
      JSON.parse(db.get<{ dimensions: string }>("select dimensions from usage_records")?.dimensions ?? "{}")
        .status,
    ).toBe("idle");
  });

  it("does not charge copied fork turns or count hosted reports twice", () => {
    const { db, store, query, usage } = fixture();
    store.append("job_a", [usage]);
    store.append("job_b", [
      {
        kind: "job.created",
        data: { harness: "pi", createdBy: { type: "person", id: "usr_lee" }, forkedFrom: { jobId: "job_a" } },
      },
      { kind: "turn.ended", turnId: "trn_a", data: { outcome: "done" } },
    ]);
    expect(queryUsage(db, query).totals.gaps).toBe(0);
    db.run("update jobs set model='hosted/demo' where id='job_c'");
    store.append("job_c", [
      {
        kind: "usage",
        data: { source: "turnpanel_hosted", model: "hosted/demo", inputTokens: 3, outputTokens: 4 },
      },
      { kind: "usage", data: { source: "harness", model: "hosted/demo", inputTokens: 3, outputTokens: 4 } },
    ]);
    expect(queryUsage(db, { ...query, filters: { job: "job_c" } }).totals.calls).toBe(1);
  });

  it("backfills usage against the model and owner at the event, not their current values", () => {
    const { db, store, ledger, query, usage } = fixture();
    store.append("job_a", [
      {
        kind: "job.created",
        data: { harness: "pi", model: "demo", createdBy: { type: "person", id: "usr_sam" } },
      },
      usage,
    ]);
    db.run("update jobs set model='unpriced',owner_id='usr_lee' where id='job_a'");
    db.run("delete from usage_records");
    db.run("delete from usage_rollups");
    ledger.backfillBatch();
    expect(queryUsage(db, { ...query, filters: { model: "demo", user: "usr_sam" } }).totals.calls).toBe(1);
    expect(queryUsage(db, { ...query, filters: { model: "unpriced" } }).totals.calls).toBe(0);
  });

  it("never bills reasoning twice or assumes unknown cache prices are free", () => {
    const tokens = {
      input: 10,
      cacheRead: 20,
      cacheWrite: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      output: 30,
      reasoning: 25,
      toolCalls: 0,
      webSearchCalls: 0,
    };
    const r = estimate(tokens, {
      model: "demo",
      speed: "standard",
      effectiveAt: "2026-01-01T00:00:00.000Z",
      rates: { input: 1, output: 2 },
    });
    expect(r.cost).toBeCloseTo(0.00007, 12);
    expect(r.unpriced).toBe(1);
  });
});
