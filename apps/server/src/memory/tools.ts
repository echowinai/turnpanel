import { memoryTools } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { Database } from "../storage/database.js";
import type { MemoryStore } from "./memory-store.js";

export interface MemoryToolsDeps {
  memory(spaceId: string): MemoryStore;
  jobWorkdir?(spaceId: string, jobId: string): string | undefined;
  /** The space's database, for the memory settings. */
  db(spaceId: string): Database;
}

/** The `space_settings` keys behind the memory settings (data-schemas.md section 3). */
export const MEMORY_SETTING_KEYS = {
  inject: "memory.inject",
  pastJobSearch: "memory.past_job_search",
  curator: "curator_enabled",
  dailyBudget: "memory.daily_budget",
} as const;

/** Every memory setting is on until a space admin turns it off. */
export function readMemorySettings(db: Database): memoryTools.MemorySettingsView {
  const on = (key: string) => {
    const row = db.get<{ value: string }>("select value from space_settings where key = ?", [key]);
    return row ? JSON.parse(row.value) !== false : true;
  };
  const budget = db.get<{ value: string }>("select value from space_settings where key = ?", [
    MEMORY_SETTING_KEYS.dailyBudget,
  ]);
  return {
    ...(budget ? { dailyBudget: Number(JSON.parse(budget.value)) } : {}),
    inject: on(MEMORY_SETTING_KEYS.inject),
    pastJobSearch: on(MEMORY_SETTING_KEYS.pastJobSearch),
    curator: on(MEMORY_SETTING_KEYS.curator),
  };
}

export function registerMemoryTools(registry: ToolRegistry, deps: MemoryToolsDeps): void {
  registry.implement(memoryTools.memorySearch, async (input, ctx) => ({
    items: await deps
      .memory(ctx.spaceId as string)
      .search(
        input.query,
        input.limit,
        ctx.principal.jobId ? deps.jobWorkdir?.(ctx.spaceId as string, ctx.principal.jobId) : undefined,
      ),
  }));

  registry.implement(memoryTools.memorySave, async (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    const result = await deps.memory(spaceId).save({
      name: input.name,
      description: input.description,
      kind: input.kind,
      pinned: input.pinned,
      body: input.body,
      edit: { old: input.old, new: input.new, all: input.all, patch: input.patch },
    });
    ctx.audit({
      action: "memory.saved",
      outcome: "success",
      target: { type: "memory", name: input.name, space: spaceId },
      details: { created: result.created, pinned: result.memory.pinned },
    });
    return result;
  });

  registry.implement(memoryTools.memoryForget, async (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    await deps.memory(spaceId).forget(input.name, { archived: input.archived });
    ctx.audit({
      action: "memory.forgotten",
      outcome: "success",
      target: { type: "memory", name: input.name, space: spaceId },
    });
    return { ok: true as const };
  });

  registry.implement(memoryTools.memoryList, (input, ctx) => {
    const store = deps.memory(ctx.spaceId as string);
    return {
      items: store.entries(input.archived),
      archivedCount: store.archivedCount(),
      folder: "/space/memory",
    };
  });

  registry.implement(memoryTools.memoryArchive, async (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    await deps.memory(spaceId).archive(input.name);
    ctx.audit({
      action: "memory.forgotten",
      outcome: "success",
      target: { type: "memory", name: input.name, space: spaceId },
      details: { archived: true },
    });
    return { ok: true as const };
  });

  registry.implement(memoryTools.memoryRestore, async (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    const result = await deps.memory(spaceId).restore(input.name);
    ctx.audit({
      action: "memory.saved",
      outcome: "success",
      target: { type: "memory", name: input.name, space: spaceId },
      details: { restored: true },
    });
    return result;
  });

  registry.implement(memoryTools.memoryHistory, (input, ctx) => ({
    items: deps.memory(ctx.spaceId as string).revisions(input.name, input.limit),
  }));

  registry.implement(memoryTools.memoryMaintenanceHistory, (input, ctx) => {
    const rows = deps.db(ctx.spaceId as string).all<{
      jobId: string | null;
      seq: number;
      createdAt: number;
      status: "pending" | "done" | "failed";
      attempts: number;
      prompt: string | null;
      reply: string | null;
      reason: string | null;
      estimatedTokens: number | null;
      inputTokens: number | null;
      outputTokens: number | null;
      changes: string | null;
    }>(
      `select job_id as jobId, seq, created_at as createdAt, status, attempts, reason, estimated_tokens as estimatedTokens, input_tokens as inputTokens, output_tokens as outputTokens, changes,
         case when created_at >= ? then prompt end as prompt,
         case when created_at >= ? then reply end as reply
       from memory_maintenance order by created_at desc, job_id, seq desc limit ? offset ?`,
      [Date.now() - 30 * 24 * 60 * 60_000, Date.now() - 30 * 24 * 60 * 60_000, input.limit, input.offset],
    );
    return { items: rows };
  });

  registry.implement(memoryTools.memorySettingsGet, (_input, ctx) =>
    readMemorySettings(deps.db(ctx.spaceId as string)),
  );

  registry.implement(memoryTools.memorySettingsSet, (input, ctx) => {
    const db = deps.db(ctx.spaceId as string);
    for (const field of ["inject", "pastJobSearch", "curator", "dailyBudget"] as const) {
      const value = input[field];
      if (value === undefined) continue;
      db.run(
        "insert into space_settings (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
        [MEMORY_SETTING_KEYS[field], JSON.stringify(value)],
      );
    }
    return readMemorySettings(db);
  });
}
