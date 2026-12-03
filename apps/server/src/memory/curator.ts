import { memoryTools } from "@turnpanel/api";
import type { MemoryStore } from "./memory-store.js";
import { findSecret, type SecretValues } from "./secret-check.js";

/**
 * One completion on the space's background model. The model manager implements it (models.md)
 * and the lead hands it to the curator; with none set the curator does nothing.
 */
type MemoryKind = memoryTools.MemoryKind;
const { MEMORY_KINDS, memoryName } = memoryTools;

export interface BackgroundModel {
  complete(prompt: string): Promise<string>;
}

export interface CuratorProposal {
  name: string;
  description: string;
  kind: MemoryKind;
  body: string;
}

export interface CuratorResult {
  saved: string[];
  /** Proposals that were dropped, with why (never the content). */
  skipped: { name: string; reason: string }[];
}

export interface CuratorDeps {
  memory: MemoryStore;
  /** The space's background model; undefined while there is none or the curator is switched off. */
  model: () => BackgroundModel | undefined;
  secrets?: SecretValues;
  /** The space's own switch (Settings); the curator is off by default for paid online models. */
  enabled?: () => boolean;
  /** Called for each memory it saves, so the audit log records it. */
  onSaved?: (name: string, created: boolean) => void;
  /** The longest transcript sent to the model, in characters; older text is cut. */
  maxTranscriptChars?: number;
}

const MAX_PROPOSALS = 5;

/**
 * Capture (memory-and-skills.md §6): after a job ends, read its transcript and propose memories.
 * Updates to existing ones are preferred to near-duplicates, and secrets never get through.
 */
export class Curator {
  constructor(private readonly deps: CuratorDeps) {}

  async capture(transcript: string): Promise<CuratorResult> {
    const result: CuratorResult = { saved: [], skipped: [] };
    const model = this.deps.model();
    if (!model || this.deps.enabled?.() === false) return result;

    // The transcript goes to the model only after the space's secret values are cut out of it.
    const clean = this.cut(transcript);
    const reply = await model.complete(this.prompt(clean));
    for (const p of parseProposals(reply).slice(0, MAX_PROPOSALS)) {
      const text = `${p.name}\n${p.description}\n${p.body}`;
      if (findSecret(text, this.deps.secrets?.() ?? [])) {
        result.skipped.push({ name: p.name, reason: "looks like a secret" });
        continue;
      }
      const existing = this.deps.memory.list().some((m) => m.name === p.name);
      try {
        await this.deps.memory.save({ name: p.name, description: p.description, kind: p.kind, body: p.body });
        result.saved.push(p.name);
        this.deps.onSaved?.(p.name, !existing);
      } catch (err) {
        result.skipped.push({ name: p.name, reason: err instanceof Error ? err.message : "not saved" });
      }
    }
    return result;
  }

  private cut(transcript: string): string {
    let text = transcript;
    for (const s of this.deps.secrets?.() ?? []) {
      if (s.value.length >= 6) text = text.split(s.value).join(`[${s.name}]`);
    }
    const max = this.deps.maxTranscriptChars ?? 60_000;
    return text.length > max ? text.slice(text.length - max) : text;
  }

  private prompt(transcript: string): string {
    const existing = this.deps.memory
      .list()
      .map((m) => `- ${m.name}: ${m.description}`)
      .join("\n");
    return [
      "You keep a shared memory for a team's organization. Read the job transcript below and propose memories worth keeping for future jobs:",
      "durable facts, decisions, preferences and where things are. Do not store secrets, passwords, keys, or the state of the task itself.",
      "If a fact belongs in an existing memory, reuse its name and give the full updated text instead of creating a near-duplicate.",
      `Kinds: ${MEMORY_KINDS.join(", ")}.`,
      `Answer with JSON only: {"memories":[{"name":"lowercase-name","description":"one line","kind":"project","body":"text"}]}. Answer {"memories":[]} if nothing is worth keeping.`,
      "",
      "Existing memories:",
      existing || "(none)",
      "",
      "Transcript:",
      transcript,
    ].join("\n");
  }
}

/** Accepts the model's reply with or without a code fence; anything malformed yields no proposals. */
export function parseProposals(reply: string): CuratorProposal[] {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end < start) return [];
  let data: unknown;
  try {
    data = JSON.parse(reply.slice(start, end + 1));
  } catch {
    return [];
  }
  const list = (data as { memories?: unknown }).memories;
  if (!Array.isArray(list)) return [];
  const out: CuratorProposal[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    if (typeof m.name !== "string" || typeof m.description !== "string" || typeof m.body !== "string")
      continue;
    if (!memoryName.safeParse(m.name).success) continue;
    const kind = MEMORY_KINDS.find((k) => k === m.kind) ?? "reference";
    out.push({ name: m.name, description: m.description.slice(0, 300), kind, body: m.body });
  }
  return out;
}
