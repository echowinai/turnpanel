import { ApiError, type spaceTools } from "@turnpanel/api";

type Allow = spaceTools.SubAgentHarness[];
type Pick = { harness?: string; model?: string };

export interface SubAgentPolicyInput {
  /** The space's allow list; null is every installed harness and model. */
  allow: Allow | null;
  /** Installed harness ids, so an allowed harness that was uninstalled is not offered. */
  installed: readonly string[];
  /** The space's default harness and model. */
  fallback: { harness: string; model: string | null };
}

/** The entries of the allow list that can run now. Null when nothing is limited. */
export function usableEntries({ allow, installed }: SubAgentPolicyInput): Allow | null {
  return allow ? allow.filter((e) => installed.includes(e.harness)) : null;
}

const allows = (e: Allow[number], model: string | null | undefined): boolean =>
  e.models === "all" || (model != null && e.models.includes(model));

/** One plain sentence on what sub-agents may use, for an error. */
export function describeAllowed(entries: Allow): string {
  if (entries.length === 0) return "No harness is allowed for sub-agents in this space.";
  const parts = entries.map(
    (e) => `${e.harness} (${e.models === "all" ? "all models" : e.models.join(", ")})`,
  );
  return `Allowed for sub-agents here: ${parts.join("; ")}. Call jobs_subAgentOptions to see them.`;
}

/**
 * Applies the space's sub-agent allow list to the harness and model a job asked for (jobs.md section 3,
 * Sub-jobs). Returns what to start with, or throws `forbidden` naming what is allowed. With no allow list
 * it returns the request unchanged.
 */
export function resolveSubAgent(policy: SubAgentPolicyInput, want: Pick): Pick {
  const entries = usableEntries(policy);
  if (!entries) return want;
  const refuse = (what: string): never => {
    throw new ApiError(
      "forbidden",
      `${what} isn't allowed for sub-agents in this space. ${describeAllowed(entries)}`,
    );
  };
  const { fallback } = policy;
  if (want.harness === undefined && want.model === undefined) {
    const byDefault = entries.find((e) => e.harness === fallback.harness && allows(e, fallback.model));
    if (byDefault) return want;
    const first = entries[0];
    if (!first) return refuse("Starting a sub-agent");
    return { harness: first.harness, model: first.models === "all" ? undefined : first.models[0] };
  }
  const harness = want.harness ?? fallback.harness;
  const entry = entries.find((e) => e.harness === harness);
  if (!entry) return refuse(`The harness ${harness}`);
  if (want.model !== undefined) {
    if (!allows(entry, want.model)) return refuse(`The model ${want.model} on ${harness}`);
    return { harness, model: want.model };
  }
  if (entry.models === "all") return { harness, model: undefined };
  // A harness limited to some models starts on the space default's model if listed, else the first listed.
  const preferred = fallback.harness === harness && fallback.model && entry.models.includes(fallback.model);
  return { harness, model: preferred ? (fallback.model as string) : entry.models[0] };
}

/** A model's id or name as people type it: "Fable 5.2", "fable-5.2" and "fable 5.2" differ only in case and punctuation. */
const squeeze = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * The id of the one model a job named loosely, by its name or its id typed another way ("Fable 5.2" or "fable-5.2"
 * for `claude-fable-5-2`, "grok 4.7" for `openrouter/x-ai/grok-4.7`), from the models known for the harness.
 * Undefined when it names a known id exactly, nothing known, or several models, so the request goes on as it was
 * (a harness may take ids and aliases it doesn't list, such as Claude Code's `opus`).
 */
export function modelIdFor(
  wanted: string,
  known: readonly { id: string; name: string }[],
): string | undefined {
  if (known.some((m) => m.id === wanted)) return undefined;
  const key = squeeze(wanted);
  if (!key) return undefined;
  const hits = new Set(
    known
      .filter((m) => [m.id, m.name, m.id.slice(m.id.lastIndexOf("/") + 1)].some((s) => squeeze(s) === key))
      .map((m) => m.id),
  );
  return hits.size === 1 ? [...hits][0] : undefined;
}
