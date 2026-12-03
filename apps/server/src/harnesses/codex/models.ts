import { HARNESS_DEFAULT_MODEL, type HarnessModel, type ModelOptions } from "@turnpanel/api";
import { isObject, type Json, list, obj, str } from "../streams.js";
import type { JobLaunch, ProcessLauncher } from "../types.js";
import { type CodexRpc, CodexRpcError, probeCodex } from "./rpc.js";

/**
 * Codex's own models (harnesses.md section 3, Models). The live list is the app server's `model/list`, paged;
 * the curated list below is only for when Codex can't be asked, so the picker isn't empty.
 */

/** The option id stored in a job's `modelOptions` for Codex's reasoning effort (`effort` on `turn/start`). */
export const CODEX_OPTION_EFFORT = "effort";

const EFFORT_LABELS: Record<string, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  ultra: "Ultra",
};
const effortLabel = (e: string) => EFFORT_LABELS[e] ?? (e ? `${e[0]?.toUpperCase()}${e.slice(1)}` : e);

const reasoning = (levels: readonly string[], byDefault: string): HarnessModel["options"][number] => ({
  kind: "select",
  id: CODEX_OPTION_EFFORT,
  label: "Reasoning",
  choices: levels.map((id) => ({
    id,
    label: effortLabel(id),
    ...(id === byDefault ? { isDefault: true } : {}),
  })),
});

const FIVE = ["low", "medium", "high", "xhigh", "max"];

/** Used only when Codex can't be asked. */
export const CODEX_FALLBACK_MODELS: readonly HarnessModel[] = [
  { id: HARNESS_DEFAULT_MODEL, label: "Default", isDefault: true, options: [] },
  {
    id: "gpt-6.2-astra",
    label: "GPT-6.2-Astra",
    options: [reasoning([...FIVE, "ultra"], "medium")],
  },
  { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", options: [reasoning(FIVE, "medium")] },
  {
    id: "gpt-6-astra",
    label: "GPT-6-Astra",
    options: [reasoning([...FIVE, "ultra"], "medium")],
  },
  { id: "gpt-5.6-sol", label: "GPT-5.6-Sol", options: [reasoning(FIVE, "medium")] },
  { id: "gpt-5.6-terra", label: "GPT-5.6-Terra", options: [reasoning(FIVE, "medium")] },
  { id: "gpt-5.6-luna", label: "GPT-5.6-Luna", options: [reasoning(FIVE, "medium")] },
];

/** `model/list` entries as picker models. Hidden entries stay out. */
export function codexModelsFrom(entries: readonly unknown[]): HarnessModel[] {
  const out: HarnessModel[] = [];
  const seen = new Set<string>();
  for (const m of entries.filter(isObject)) {
    const id = str(m, "id") ?? str(m, "model");
    if (!id || m.hidden === true || seen.has(id)) continue;
    seen.add(id);
    const efforts = list(m, "supportedReasoningEfforts")
      .filter(isObject)
      .map((e) => str(e, "reasoningEffort"))
      .filter((e): e is string => Boolean(e));
    const wanted = str(m, "defaultReasoningEffort");
    const byDefault = wanted && efforts.includes(wanted) ? wanted : efforts[0];
    const description = str(m, "description");
    out.push({
      id,
      label: str(m, "displayName") || id,
      ...(description ? { description } : {}),
      ...(m.isDefault === true ? { isDefault: true } : {}),
      options: efforts.length > 0 && byDefault ? [reasoning(efforts, byDefault)] : [],
    });
  }
  return out;
}

/** Every page of `model/list`. */
export async function listCodexModels(rpc: Pick<CodexRpc, "request">): Promise<HarnessModel[]> {
  const entries: unknown[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const res: Json = await rpc.request("model/list", cursor ? { cursor } : {});
    entries.push(...list(res, "data"));
    cursor = str(res, "nextCursor");
    if (!cursor) break;
  }
  return codexModelsFrom(entries);
}

/** The model and effort a turn asks for: no model for Codex's own default. */
export function codexTurnParams(model: string | undefined, options: ModelOptions = {}): Json {
  const effort = options[CODEX_OPTION_EFFORT];
  return {
    ...(model && model !== HARNESS_DEFAULT_MODEL ? { model } : {}),
    ...(typeof effort === "string" && effort ? { effort } : {}),
  };
}

/**
 * Starts a short-lived `codex app-server` as the person's own user, so the list is the one their account gets,
 * asks for `model/list` and ends it. Throws when Codex can't be started or doesn't answer in time.
 */
export async function probeCodexModels(opts: {
  launcher: ProcessLauncher;
  command: string;
  user: string;
  home: string;
  timeoutMs: number;
}): Promise<HarnessModel[]> {
  return probeCodex(
    { ...opts, cwd: opts.home, env: { HOME: opts.home, NO_COLOR: "1" }, label: "Codex models" },
    listCodexModels,
  );
}

/** codex-acp sends a provider override on resume, which prevents Codex from restoring the recorded model itself. */
export async function recordedCodexModel(
  job: JobLaunch,
  command: string,
  sessionId: string,
): Promise<{ model?: string; effort?: string }> {
  return probeCodex(
    {
      launcher: job.launcher,
      command,
      user: job.user,
      cwd: job.workdir,
      env: { ...job.env, HOME: job.home },
      label: "Codex session model",
      timeoutMs: 10_000,
    },
    async (rpc) => {
      try {
        const thread = obj(await rpc.request("thread/read", { threadId: sessionId }), "thread");
        return { model: str(thread, "model"), effort: str(thread, "reasoningEffort") };
      } catch (err) {
        // Let the ordinary ACP resume path report a missing session and start a new one.
        if (err instanceof CodexRpcError && err.code === -32600 && /^thread not loaded:/.test(err.message))
          return {};
        throw err;
      }
    },
  );
}
