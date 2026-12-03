import {
  HARNESS_DEFAULT_MODEL,
  type HarnessModel,
  type HarnessModelOption,
  type ModelOptions,
} from "@turnpanel/api";
import { isObject, type Json, list, str } from "../streams.js";

/**
 * Claude Code's own models (harnesses.md section 3, Models). The list comes from Anthropic's Models API with the
 * person's kept sign-in, so a new model needs no release here. This curated list is the fallback when that can't
 * answer (air-gapped, no sign-in, offline), and it holds what the API doesn't say: fast mode, the context window
 * choice and each model's default effort.
 *
 * The rows of the CLI's `initialize` answer only adjust options. Effort levels a row doesn't list are dropped, and
 * fast mode stays only where a row says the model has it. A model with no row stays: with telemetry off, as TurnPanel
 * launches it, the CLI lists only a few models, so a missing row says nothing about the account.
 *
 * Full ids, never the moving aliases (`opus`, `sonnet`): a job that stored an alias would change model the day
 * the alias moves.
 */

/** Option ids stored in a job's `modelOptions`. */
export const CLAUDE_OPTION = {
  effort: "effort",
  fastMode: "fastMode",
  contextWindow: "contextWindow",
} as const;

/** Claude Code's `--effort` levels. */
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
type EffortLevel = (typeof EFFORT_LEVELS)[number];
/** Extra high plus Claude Code's workflow orchestration. */
const ULTRACODE = "ultracode";

const EFFORT_LABEL: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  [ULTRACODE]: "Ultracode",
};

/** The `[1m]` suffix asks for the 1M-token context window on a model that has both. */
const SUFFIX_1M = "[1m]";
const CONTEXT_1M = "1m";

const effort = (levels: readonly string[], byDefault: string): HarnessModelOption => ({
  kind: "select",
  id: CLAUDE_OPTION.effort,
  label: "Effort",
  choices: levels.map((id) => ({
    id,
    label: EFFORT_LABEL[id] ?? id,
    ...(id === byDefault ? { isDefault: true } : {}),
  })),
});

const FAST_MODE: HarnessModelOption = {
  kind: "boolean",
  id: CLAUDE_OPTION.fastMode,
  label: "Fast mode",
  default: false,
};

const CONTEXT_WINDOW: HarnessModelOption = {
  kind: "select",
  id: CLAUDE_OPTION.contextWindow,
  label: "Context window",
  choices: [
    { id: "200k", label: "200K tokens", isDefault: true },
    { id: CONTEXT_1M, label: "1M tokens" },
  ],
};

const ALL = EFFORT_LEVELS;
const ALL_ULTRACODE = [...EFFORT_LEVELS, ULTRACODE];

export const CLAUDE_CODE_MODELS: readonly HarnessModel[] = [
  { id: HARNESS_DEFAULT_MODEL, label: "Default (recommended)", isDefault: true, options: [] },
  { id: "claude-opus-5-5", label: "Opus 5.5", options: [effort(ALL_ULTRACODE, "medium"), FAST_MODE] },
  { id: "claude-fable-5-2", label: "Fable 5.2", options: [effort(ALL_ULTRACODE, "medium")] },
  { id: "claude-fable-5-1", label: "Fable 5.1", options: [effort(ALL_ULTRACODE, "medium")] },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5", options: [effort(ALL, "high")] },
  { id: "claude-haiku-5-5", label: "Haiku 5.5", options: [effort(ALL, "medium")] },
  { id: "claude-opus-5", label: "Opus 5", options: [effort(ALL_ULTRACODE, "high"), FAST_MODE] },
  {
    id: "claude-opus-4-6",
    label: "Opus 4.6",
    options: [effort(["low", "medium", "high", "max"], "high"), FAST_MODE, CONTEXT_WINDOW],
  },
  {
    id: "claude-sonnet-4-6",
    label: "Sonnet 4.6",
    options: [effort(["low", "medium", "high"], "high"), CONTEXT_WINDOW],
  },
];

/** One row of the `models` Claude Code's `initialize` answer carries. */
interface InitRow {
  value: string;
  resolvedModel?: string;
  description?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
  supportsFastMode?: boolean;
}

/** The `models` of an `initialize` answer, read defensively. */
export function claudeInitModels(response: Json | undefined): InitRow[] {
  return list(response, "models")
    .filter(isObject)
    .flatMap((r): InitRow[] => {
      const value = str(r, "value");
      if (!value) return [];
      const levels = Array.isArray(r.supportedEffortLevels)
        ? r.supportedEffortLevels.filter((l): l is string => typeof l === "string")
        : undefined;
      return [
        {
          value,
          ...(str(r, "resolvedModel") ? { resolvedModel: str(r, "resolvedModel") } : {}),
          ...(str(r, "description") ? { description: str(r, "description") } : {}),
          ...(typeof r.supportsEffort === "boolean" ? { supportsEffort: r.supportsEffort } : {}),
          ...(levels ? { supportedEffortLevels: levels } : {}),
          ...(typeof r.supportsFastMode === "boolean" ? { supportsFastMode: r.supportsFastMode } : {}),
        },
      ];
    });
}

/** What "Default" means today, from the CLI's own default row ("Opus 5.5 · Best for everyday tasks"). Never guessed. */
function defaultResolvesTo(rows: readonly InitRow[]): string | undefined {
  const row = rows.find((r) => r.value === HARNESS_DEFAULT_MODEL);
  const head = row?.description?.split("·")[0]?.trim() ?? "";
  return head && head.length <= 40 ? head : undefined;
}

/** An effort option cut down to `supported`, keeping a default; undefined when none of its levels are left. */
function narrowEffort(
  option: Extract<HarnessModelOption, { kind: "select" }>,
  supported: readonly string[],
): HarnessModelOption | undefined {
  const choices = option.choices.filter((c) =>
    c.id === ULTRACODE ? supported.includes("xhigh") : supported.includes(c.id),
  );
  const [first, ...rest] = choices;
  if (!first) return undefined;
  return {
    ...option,
    choices: choices.some((c) => c.isDefault) ? choices : [{ ...first, isDefault: true }, ...rest],
  };
}

/** One model of Anthropic's Models API that can still be used. */
export interface ClaudeApiModel {
  id: string;
  label: string;
  /** The effort levels it takes; empty when it takes none. */
  effort: string[];
}

const isPast = (value: unknown, now: number): boolean =>
  typeof value === "string" && Date.parse(value) <= now;

/** The `data` of a Models API answer, read defensively, without the models already deprecated or retired. */
export function claudeApiModels(body: unknown, now: number): ClaudeApiModel[] {
  if (!isObject(body)) return [];
  return list(body, "data")
    .filter(isObject)
    .flatMap((row): ClaudeApiModel[] => {
      const id = str(row, "id");
      if (!id || isPast(row.deprecated_at, now) || isPast(row.retires_at, now)) return [];
      const capabilities = isObject(row.capabilities) ? row.capabilities : {};
      const levels = isObject(capabilities.effort) ? capabilities.effort : {};
      const supported = (level: string) => {
        const entry = levels[level];
        return isObject(entry) && entry.supported === true;
      };
      return [
        {
          id,
          label: (str(row, "display_name") ?? id).replace(/^Claude /, ""),
          effort: levels.supported === true ? EFFORT_LEVELS.filter(supported) : [],
        },
      ];
    });
}

/** The options of a model this file doesn't know: only effort, with ultracode where Opus and Fable can run it. */
function optionsForNewModel(row: ClaudeApiModel): HarnessModelOption[] {
  const [first] = row.effort;
  if (!first) return [];
  const ultracode = row.effort.includes("xhigh") && /^claude-(opus|fable)-/.test(row.id);
  const levels = ultracode ? [...row.effort, ULTRACODE] : row.effort;
  return [effort(levels, row.effort.includes("high") ? "high" : first)];
}

/**
 * The picker's list from the Models API, newest first as it answers, under Default. `known` gives a model's other
 * options and Default's "resolves to": what a job reported when there is one, else the curated list.
 */
export function claudeModelsFromApi(
  rows: readonly ClaudeApiModel[],
  known: readonly HarnessModel[] = CLAUDE_CODE_MODELS,
): HarnessModel[] {
  const byDefault = known.find((m) => m.id === HARNESS_DEFAULT_MODEL);
  return [
    ...(byDefault ? [byDefault] : []),
    ...rows.map((row): HarnessModel => {
      const base = known.find((m) => m.id === row.id);
      if (!base) return { id: row.id, label: row.label, options: optionsForNewModel(row) };
      const options = base.options.flatMap((option): HarnessModelOption[] => {
        if (option.id !== CLAUDE_OPTION.effort || option.kind !== "select") return [option];
        const narrowed = narrowEffort(option, row.effort);
        return narrowed ? [narrowed] : [];
      });
      return { ...base, label: row.label, options };
    }),
  ];
}

/** The curated list, with each model's options adjusted by its row of the CLI's `initialize` models, where it has one. */
export function claudeModelsFor(rows: readonly InitRow[] | undefined): HarnessModel[] {
  const out: HarnessModel[] = [];
  for (const base of CLAUDE_CODE_MODELS) {
    if (base.id === HARNESS_DEFAULT_MODEL) {
      const resolvesTo = rows ? defaultResolvesTo(rows) : undefined;
      out.push(resolvesTo ? { ...base, resolvesTo } : base);
      continue;
    }
    if (!rows || rows.length === 0) {
      out.push(base);
      continue;
    }
    const row = rows.find((r) => r.value === base.id || r.resolvedModel === base.id);
    if (!row) {
      out.push(base);
      continue;
    }
    const supported = row.supportedEffortLevels;
    const options = base.options.flatMap((option): HarnessModelOption[] => {
      if (option.id === CLAUDE_OPTION.fastMode) return row.supportsFastMode === true ? [option] : [];
      if (option.id !== CLAUDE_OPTION.effort || option.kind !== "select") return [option];
      if (row.supportsEffort === false) return [];
      if (!supported || supported.length === 0) return [option];
      const narrowed = narrowEffort(option, supported);
      return narrowed ? [narrowed] : [];
    });
    out.push({ ...base, options });
  }
  return out;
}

/** The model as Claude Code takes it: undefined for its own default, with `[1m]` for the 1M window. */
export function claudeModelArg(model: string | undefined, options: ModelOptions = {}): string | undefined {
  if (!model || model === HARNESS_DEFAULT_MODEL) return undefined;
  const base = model.endsWith(SUFFIX_1M) ? model.slice(0, -SUFFIX_1M.length) : model;
  return options[CLAUDE_OPTION.contextWindow] === CONTEXT_1M ? `${base}${SUFFIX_1M}` : base;
}

/** What the options become: the `--effort` level, and the session settings fast mode and ultracode are. */
export function claudeOptionSettings(options: ModelOptions = {}): {
  effort?: EffortLevel;
  fastMode: boolean;
  ultracode: boolean;
} {
  const chosen = options[CLAUDE_OPTION.effort];
  const fastMode = options[CLAUDE_OPTION.fastMode] === true;
  if (chosen === ULTRACODE) return { effort: "xhigh", fastMode, ultracode: true };
  if (typeof chosen === "string" && (EFFORT_LEVELS as readonly string[]).includes(chosen)) {
    return { effort: chosen as EffortLevel, fastMode, ultracode: false };
  }
  return { fastMode, ultracode: false };
}
