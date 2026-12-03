import type { ModelEntry } from "./availability";

/** A thread of this many messages (user and assistant) is long enough for a small model to lose the plot. */
export const LONG_THREAD_MESSAGES = 8;

/** The parameter count in a model's name ("qwen3-8b", "gemma-2-2b-it"), the largest if several; undefined if none. */
export function sizeFromName(name: string): number | undefined {
  const sizes = [...name.matchAll(/(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)\s*b(?![a-z])/gi)]
    .map((m) => Number(m[1]))
    .filter((n) => Number.isFinite(n) && n > 0);
  return sizes.length ? Math.max(...sizes) : undefined;
}

/** A 2 or 3 bit quantisation loses a lot; the others are fine for this purpose. */
function harshQuant(q: string | undefined): boolean {
  return q !== undefined && /(^|[^0-9])(IQ|Q)[123]([^0-9]|$)/i.test(q);
}

/**
 * v1's long-context caution, in v2's terms: a local model that is small by its name, or squeezed to two or
 * three bits, tends to lose track after a few turns. Returns the line to show, or null. Only local models are
 * judged (a provider's model says nothing about its size), and a model whose context window is short says so.
 */
export function longContextWarning(
  model: Pick<ModelEntry, "kind" | "name" | "quantisation" | "contextLength"> | undefined,
  messages: number,
): string | null {
  if (model?.kind !== "local" || messages < LONG_THREAD_MESSAGES) return null;
  const size = sizeFromName(model.name);
  const small = size !== undefined && size <= 4;
  const squeezed = harshQuant(model.quantisation);
  const short = model.contextLength !== undefined && model.contextLength <= 8192;
  if (!small && !squeezed && !short) return null;
  const why = small
    ? `${model.name} is a small model`
    : squeezed
      ? `${model.name} is heavily compressed (${model.quantisation})`
      : `${model.name} has a short memory of ${model.contextLength?.toLocaleString()} tokens`;
  return `${why}, and this job is getting long. It may lose track of earlier steps. A new job or a larger model will be steadier.`;
}
