import { ApiError, preferencesTools as t } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { Database } from "../storage/database.js";

type Preferences = t.PersonPreferences;

/**
 * `preferences.get` and `.set` over the signed-in person's `person_preferences` rows (screens.md section 7,
 * Settings > Chat). One row per preference, so saving one never overwrites another saved on a second device at the
 * same time; a preference with no row, or one whose stored value no longer fits, is at its default.
 */
export function registerPreferencesTools(registry: ToolRegistry, deps: { cluster: Database }): void {
  const historyKey = "searchHistory";
  const view = (personId: string): Preferences => {
    const rows = deps.cluster.all<{ key: string; value: string }>(
      "select key, value from person_preferences where person_id = ? and key <> ?",
      [personId, historyKey],
    );
    const out: Preferences = { ...t.DEFAULT_PREFERENCES };
    for (const { key, value } of rows) {
      if (!(key in t.personPreferences.shape)) continue;
      try {
        const field = t.personPreferences.shape[key as keyof Preferences].safeParse(JSON.parse(value));
        if (field.success) Object.assign(out, { [key]: field.data });
      } catch {
        // A value that isn't JSON is at its default.
      }
    }
    return out;
  };

  const history = (personId: string, now: number): t.SearchOpen[] => {
    const row = deps.cluster.get<{ value: string }>(
      "select value from person_preferences where person_id = ? and key = ?",
      [personId, historyKey],
    );
    if (!row) return [];
    const parsed = t.searchHistory.safeParse(JSON.parse(row.value));
    return parsed.success ? parsed.data.items.filter((item) => item.at > now - t.searchHistoryMaxAge) : [];
  };
  registry.implement(t.searchHistoryGet, (_input, ctx) => {
    if (!ctx.principal.personId) throw new ApiError("unauthenticated", "Sign in first.");
    return { items: history(ctx.principal.personId, Date.now()) };
  });
  registry.implement(t.searchHistoryRecord, ({ items }, ctx) => {
    const me = ctx.principal.personId;
    if (!me) throw new ApiError("unauthenticated", "Sign in first.");
    const now = Date.now();
    deps.cluster.transaction(() => {
      const opens = [...history(me, now), ...items.map((item) => ({ ...item, at: now }))].slice(
        -t.searchHistoryLimit,
      );
      deps.cluster.run(
        `insert into person_preferences (person_id, key, value, updated_at) values (?, ?, ?, ?)
         on conflict (person_id, key) do update set value = excluded.value, updated_at = excluded.updated_at`,
        [me, historyKey, JSON.stringify({ items: opens }), new Date(now).toISOString()],
      );
    });
    return {};
  });
  registry.implement(t.searchHistoryClear, (_input, ctx) => {
    if (!ctx.principal.personId) throw new ApiError("unauthenticated", "Sign in first.");
    deps.cluster.run("delete from person_preferences where person_id = ? and key = ?", [
      ctx.principal.personId,
      historyKey,
    ]);
    return {};
  });

  registry.implement(t.preferencesGet, (_input, ctx) => {
    if (!ctx.principal.personId) throw new ApiError("unauthenticated", "Sign in first.");
    return view(ctx.principal.personId);
  });

  registry.implement(t.preferencesSet, (input, ctx) => {
    const me = ctx.principal.personId;
    if (!me) throw new ApiError("unauthenticated", "Sign in first.");
    const at = new Date().toISOString();
    deps.cluster.transaction(() => {
      for (const [key, value] of Object.entries(input)) {
        if (value === undefined) continue;
        deps.cluster.run(
          `insert into person_preferences (person_id, key, value, updated_at) values (?, ?, ?, ?)
           on conflict (person_id, key) do update set value = excluded.value, updated_at = excluded.updated_at`,
          [me, key, JSON.stringify(value), at],
        );
      }
    });
    return view(me);
  });
}
