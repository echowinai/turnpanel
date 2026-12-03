import { safeModelName } from "./catalogue.js";

/** What a job can run on, as `models.list` describes it. */
export interface UsableModel {
  id: string;
  kind: "local" | "provider" | "hosted";
}

/**
 * The model a job continues on (jobs.md section 3, v1-migration.md "Jobs"):
 * - `keep`: the job's model is one this space has (or the job has none, and the harness picks).
 * - `match`: the job names a model the way an older version did (v1 kept bare ids such as `gpt-6-sol` or
 *   `turnpanel-free`, without the `local/`, `hosted/` or provider prefix); this is the same model here.
 * - `fallback`: no such model here, so the space's default model stands in.
 * - `missing`: no such model and no default to use; the person picks one.
 */
export type JobModelChoice =
  | { kind: "keep" }
  | { kind: "match"; from: string; to: string }
  | { kind: "fallback"; from: string; to: string }
  | { kind: "missing"; from: string };

const KIND_ORDER: Record<UsableModel["kind"], number> = { local: 0, provider: 1, hosted: 2 };

/** Pure: the caller lists the space's models and reads its default model. */
export function chooseJobModel(
  wanted: string | null | undefined,
  items: readonly UsableModel[],
  spaceDefault?: string | null,
): JobModelChoice {
  if (!wanted) return { kind: "keep" };
  if (items.some((m) => m.id === wanted)) return { kind: "keep" };
  const ordered = [...items].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
  const local = new Set([`local/${wanted}`, `local/${safeModelName(wanted)}`]);
  const same =
    ordered.find((m) => local.has(m.id)) ??
    // `<provider>/<wanted>` and `hosted/<wanted>`: v1 named a provider's model without its provider.
    ordered.find((m) => m.id.endsWith(`/${wanted}`));
  if (same) return { kind: "match", from: wanted, to: same.id };
  if (spaceDefault && spaceDefault !== wanted && items.some((m) => m.id === spaceDefault)) {
    return { kind: "fallback", from: wanted, to: spaceDefault };
  }
  return { kind: "missing", from: wanted };
}
