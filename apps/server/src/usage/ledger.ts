import { createHash } from "node:crypto";
import { type JobEvent, type UsagePrice, type UsageTokens, usageTokens } from "@turnpanel/api";
import type { Database } from "../storage/database.js";
import { estimate } from "./prices.js";

export const dimensions = [
  "org",
  "space",
  "harness",
  "model",
  "account",
  "user",
  "automation",
  "app",
  "job",
  "root",
  "subagent",
  "speed",
  "status",
] as const;
export const tokenColumns = [
  "input",
  "cacheRead",
  "cacheWrite",
  "cacheWrite5m",
  "cacheWrite1h",
  "output",
  "reasoning",
  "toolCalls",
  "webSearchCalls",
] as const;
export interface UsageEnvironment {
  org: string;
  price(model: string, speed: UsagePrice["speed"], at: string, historical: boolean): UsagePrice | undefined;
  account(user: string, harness: string): string | undefined;
}
interface JobRow {
  id: string;
  owner_id: string;
  harness: string;
  model: string | null;
  parent_job_id: string | null;
  created_by: string;
  origin: string | null;
  model_options: string | null;
  status: string;
}
const safeObject = (text: string | null): Record<string, unknown> => {
  try {
    return JSON.parse(text ?? "{}");
  } catch {
    return {};
  }
};

/** Transactional projection of the canonical event store. Replaying a stored event is harmless. */
export class UsageLedger {
  constructor(
    private readonly db: Database,
    private readonly space: string,
    private readonly env?: UsageEnvironment,
  ) {}

  record(event: JobEvent, historical = false): void {
    if (event.kind === "job.status") {
      this.db.run("update usage_rollups set status=? where job=?", [event.data.status, event.jobId]);
      return;
    }
    if (event.kind !== "usage" && event.kind !== "turn.ended") return;
    const job = this.db.get<JobRow>("select * from jobs where id=?", [event.jobId]);
    if (!job) return;
    const created = this.db.get<{ data: string }>(
      "select data from job_events where job_id=? and kind='job.created' order by seq limit 1",
      [event.jobId],
    );
    const creation = safeObject(created?.data ?? null);
    const fork = creation.forkedFrom as { jobId?: string } | undefined;
    if (
      fork?.jobId &&
      event.turnId &&
      this.db.get("select 1 from job_events where job_id=? and turn_id=? limit 1", [fork.jobId, event.turnId])
    )
      return;
    if (historical) {
      const latest = (kind: string): Record<string, unknown> & { _sequence: number } => {
        const row = this.db.get<{ data: string; seq: number }>(
          "select data,seq from job_events where job_id=? and kind=? and seq<=? order by seq desc limit 1",
          [event.jobId, kind, event.seq],
        );
        return { ...safeObject(row?.data ?? null), _sequence: row?.seq ?? 0 };
      };
      const modelChange = latest("job.model");
      const harnessChange = latest("job.harness");
      const ownerChange = latest("job.owner");
      job.harness =
        typeof harnessChange.to === "string"
          ? harnessChange.to
          : typeof creation.harness === "string"
            ? creation.harness
            : job.harness;
      const afterHarness = modelChange._sequence > harnessChange._sequence;
      job.model =
        afterHarness && typeof modelChange.to === "string"
          ? modelChange.to
          : harnessChange._sequence > 0
            ? typeof harnessChange.model === "string"
              ? harnessChange.model
              : "Unknown"
            : typeof creation.model === "string"
              ? creation.model
              : job.model;
      job.model_options = JSON.stringify(
        afterHarness
          ? (modelChange.options ?? {})
          : harnessChange._sequence > 0
            ? {}
            : (creation.modelOptions ?? {}),
      );
      const owner = ownerChange.to as { id?: string } | undefined;
      const creator = creation.createdBy as { type?: string; id?: string } | undefined;
      if (owner?.id) job.owner_id = owner.id;
      else if (creator?.type === "person" && creator.id) job.owner_id = creator.id;
    }
    // Every completed turn without token usage is an explicit coverage gap, including cost-only readings.
    const gap = event.kind === "turn.ended";
    if (
      gap &&
      this.db.get("select 1 from job_events where job_id=? and turn_id is ? and kind='usage' limit 1", [
        event.jobId,
        event.turnId ?? null,
      ])
    )
      return;
    const data = event.kind === "usage" ? event.data : undefined;
    const missingTokens = !gap && (data?.inputTokens === undefined || data?.outputTokens === undefined);
    const tokens: UsageTokens = usageTokens.parse({
      input: data?.inputTokens,
      cacheRead: data?.cachedInputTokens,
      cacheWrite: data?.cacheWriteTokens,
      cacheWrite5m: data?.cacheWrite5mTokens,
      cacheWrite1h: data?.cacheWrite1hTokens,
      output: data?.outputTokens,
      reasoning: data?.reasoningTokens,
      toolCalls: data?.toolCalls,
      webSearchCalls: data?.webSearchCalls,
    });
    let creator = safeObject(job.created_by);
    let origin = safeObject(job.origin);
    const options = safeObject(job.model_options);
    const speed =
      data?.speed ??
      (options.speed === "fast" || options.fastMode === true
        ? "fast"
        : options.serviceTier === "priority" || options.service_tier === "priority"
          ? "premium"
          : "standard");
    // Pi may report only the bare endpoint model; preserve its configured provider namespace.
    const model =
      data?.model && job.model?.endsWith("/" + data.model)
        ? job.model
        : (data?.model ?? job.model ?? "Unknown");
    if (data?.source === "harness" && model.startsWith("hosted/")) return;
    let root = job.id;
    let parent = job.parent_job_id;
    const seen = new Set([root]);
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      root = parent;
      const ancestor = this.db.get<JobRow>("select * from jobs where id=?", [parent]);
      if (creator.type !== "automation" && safeObject(ancestor?.created_by ?? null).type === "automation")
        creator = safeObject(ancestor?.created_by ?? null);
      if (origin.kind !== "app" && safeObject(ancestor?.origin ?? null).kind === "app")
        origin = safeObject(ancestor?.origin ?? null);
      parent = ancestor?.parent_job_id ?? null;
    }
    const dims = {
      org: this.env?.org ?? "Organization",
      space: this.space,
      harness: job.harness,
      model,
      account:
        data?.account ?? (historical ? "Unknown" : this.env?.account(job.owner_id, job.harness)) ?? "Unknown",
      user: job.owner_id,
      automation: creator.type === "automation" && typeof creator.id === "string" ? creator.id : "None",
      app: origin.kind === "app" && typeof origin.appId === "string" ? origin.appId : "None",
      job: job.id,
      root,
      subagent: job.parent_job_id ? job.id : "None",
      speed,
      status: job.status,
    };
    const price = gap ? undefined : this.env?.price(model, speed, event.at, historical);
    const estimated = estimate(tokens, price);
    const anyBillableTokens = [
      tokens.input,
      tokens.cacheRead,
      tokens.cacheWrite,
      tokens.cacheWrite5m,
      tokens.cacheWrite1h,
      tokens.output,
      tokens.toolCalls,
      tokens.webSearchCalls,
    ].some((n) => n > 0);
    if (
      (!price || missingTokens || estimated.unpriced > 0 || !anyBillableTokens) &&
      data?.costUsd !== undefined &&
      data.costUsd >= 0
    ) {
      for (const type of Object.keys(estimated.costs)) delete estimated.costs[type];
      estimated.costs.reported = data.costUsd;
      estimated.cost = data.costUsd;
      estimated.unpriced = 0;
    }
    const hour = `${event.at.slice(0, 13)}:00:00.000Z`;
    const key = createHash("sha256")
      .update(JSON.stringify({ ...dims, status: undefined }))
      .digest("hex");
    this.db.transaction(() => {
      if (
        this.db.run("insert or ignore into usage_records values(?,?,?,?,?,?,?,?,?,?,?)", [
          event.id,
          event.at,
          event.jobId,
          JSON.stringify(dims),
          JSON.stringify(tokens),
          price ? JSON.stringify(price) : null,
          JSON.stringify(estimated.costs),
          estimated.cost,
          estimated.savings,
          estimated.unpriced,
          gap || missingTokens ? 1 : 0,
        ]).changes === 0
      )
        return;
      const old = this.db.get<{ costs: string }>(
        "select costs from usage_rollups where hour=? and dimension_key=?",
        [hour, key],
      );
      const costs = old ? (JSON.parse(old.costs) as Record<string, number>) : {};
      for (const [type, amount] of Object.entries(estimated.costs)) costs[type] = (costs[type] ?? 0) + amount;
      const columns = [
        "hour",
        "dimension_key",
        ...dimensions,
        ...tokenColumns,
        "costs",
        "cost",
        "savings",
        "calls",
        "unpriced",
        "gaps",
      ];
      const values = [
        hour,
        key,
        ...dimensions.map((d) => dims[d]),
        ...tokenColumns.map((t) => tokens[t]),
        JSON.stringify(costs),
        estimated.cost,
        estimated.savings,
        gap ? 0 : 1,
        estimated.unpriced,
        gap || missingTokens ? 1 : 0,
      ];
      const additions = [...tokenColumns, "cost", "savings", "calls", "unpriced", "gaps"].map(
        (c) => `${c}=${c}+excluded.${c}`,
      );
      this.db.run(
        `insert into usage_rollups(${columns.join(",")}) values(${columns.map(() => "?").join(",")}) on conflict(hour,dimension_key) do update set ${additions.join(",")}, costs=excluded.costs, status=excluded.status`,
        values,
      );
    });
  }

  /** Small restartable batches, called only from the background repair queue. */
  backfillBatch(limit = 250): boolean {
    const state = this.db.get<{ job: string; seq: number; complete: number }>(
      "select * from usage_backfill where id=1",
    );
    if (state?.complete) return true;
    const rows = this.db.all<{
      id: string;
      at: string;
      job_id: string;
      seq: number;
      kind: JobEvent["kind"];
      turn_id: string | null;
      data: string;
    }>("select * from job_events where (job_id,seq)>(?,?) order by job_id,seq limit ?", [
      state?.job ?? "",
      state?.seq ?? 0,
      limit,
    ]);
    this.db.transaction(() => {
      for (const r of rows)
        if (r.kind === "usage" || r.kind === "turn.ended")
          this.record(
            {
              id: r.id,
              at: r.at,
              jobId: r.job_id,
              spaceId: this.space,
              seq: r.seq,
              kind: r.kind,
              turnId: r.turn_id ?? undefined,
              data: JSON.parse(r.data),
            } as JobEvent,
            true,
          );
      this.db.run("update usage_backfill set job=?, seq=?, complete=? where id=1", [
        rows.at(-1)?.job_id ?? state?.job ?? "",
        rows.at(-1)?.seq ?? state?.seq ?? 0,
        rows.length < limit ? 1 : 0,
      ]);
    });
    return rows.length < limit;
  }
}
