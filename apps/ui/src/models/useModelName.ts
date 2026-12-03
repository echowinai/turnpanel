import { HARNESS_DEFAULT_MODEL } from "@turnpanel/api";
import { useTool } from "../api/hooks";

/**
 * A job's model as words, as its harness names it ("Opus 5.5"). A job on its harness's default names the model
 * that default means now, not the harness. A chosen model the harness doesn't list (or pi's, which come from
 * TurnPanel's models) keeps its id. Null while the harness hasn't said what its default is.
 */
export function useModelName(
  spaceId: string,
  harness: string,
  model: string | null | undefined,
): string | null {
  const onDefault = !model || model === HARNESS_DEFAULT_MODEL;
  // Pi runs TurnPanel's models, which have no harness default to look up.
  const models = useTool(
    "harnesses.models",
    { harness },
    { space: spaceId, enabled: harness !== "" && harness !== "pi", staleTime: 5 * 60_000 },
  );
  const items = models.data?.items;
  if (!onDefault) return items?.find((m) => m.id === model)?.label ?? model;
  if (!items) return null;
  // The harness's own answer for its default, else the model it marks as the one it starts on.
  const named = items.find((m) => m.id === HARNESS_DEFAULT_MODEL)?.resolvesTo;
  return named ?? items.find((m) => m.isDefault && m.id !== HARNESS_DEFAULT_MODEL)?.label ?? null;
}
