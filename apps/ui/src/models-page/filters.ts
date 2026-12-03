import type { ModelEntry } from "../models/availability";

/** The filter bar's three choices (v1's ModelFilterBar): what a model can do, how big it is, and whether it fits. */
export interface ModelFilters {
  capability: "any" | "vision" | "tools" | "reasoning";
  size: "any" | "small" | "medium" | "large";
  fit: "any" | "fits";
}

export const NO_FILTERS: ModelFilters = { capability: "any", size: "any", fit: "any" };

const GB = 1024 ** 3;

/** Small is under 4 GB on disk, medium up to 16 GB, large beyond. */
export function sizeClass(bytes: number): "small" | "medium" | "large" {
  return bytes < 4 * GB ? "small" : bytes <= 16 * GB ? "medium" : "large";
}

export function activeFilterCount(f: ModelFilters): number {
  return (Object.keys(NO_FILTERS) as (keyof ModelFilters)[]).filter((k) => f[k] !== NO_FILTERS[k]).length;
}

/** Whether a size and fit verdict pass the size and fit filters (used for catalogue files as well as installed models). */
export function passesSizeAndFit(
  f: ModelFilters,
  bytes: number | undefined,
  verdict: "fits" | "tight" | "too_big" | undefined,
): boolean {
  if (f.size !== "any" && bytes !== undefined && sizeClass(bytes) !== f.size) return false;
  if (f.fit === "fits" && verdict === "too_big") return false;
  return true;
}

export function passesModelFilters(f: ModelFilters, m: ModelEntry): boolean {
  if (f.capability !== "any" && !m.capabilities[f.capability]) return false;
  return passesSizeAndFit(f, m.bytes, m.fit?.verdict);
}

/** Words that a catalogue repository's tags use for models that read images. */
const VISION_TAGS = ["image-text-to-text", "vision", "multimodal", "image-to-text"];

/** A catalogue repository's capability can only be read from its tags; tools and reasoning are not tagged reliably. */
export function repoHasCapability(tags: readonly string[], capability: ModelFilters["capability"]): boolean {
  if (capability === "any") return true;
  if (capability === "vision") return tags.some((t) => VISION_TAGS.includes(t.toLowerCase()));
  return true;
}
