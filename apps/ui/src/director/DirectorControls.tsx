import type { DirectorStatus } from "@turnpanel/api";
import { useTool } from "../api/hooks";
import { Select } from "../design/kit";
import { HarnessModelPicker } from "../models/HarnessModelPicker";
import { ModelPicker } from "../models/ModelPicker";
import type { useDirectorAction } from "./useDirector";

type Settings = ReturnType<typeof useDirectorAction<"director.settings.set">>;

/** Director keeps model options as words; a switch is "true" or "false". */
const fromStored = (o: Record<string, string>): Record<string, string | boolean> =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === "true" ? true : v === "false" ? false : v]));
const toStored = (o: Record<string, string | boolean>): Record<string, string> =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));

/** The harnesses installed in the Director space, which is where Director runs (director.md section 2). */
export function useDirectorHarnesses(spaceId: string | undefined) {
  const list = useTool("harnesses.list", {}, { space: spaceId ?? "", enabled: Boolean(spaceId) });
  return { ...list, installed: (list.data?.items ?? []).filter((h) => h.installed) };
}

/** The harness Director runs on: changing it starts the new one on its own default model, between turns. */
export function DirectorHarnessSelect({
  status,
  save,
  className = "",
  size,
}: {
  status: DirectorStatus;
  save: Settings;
  className?: string;
  size?: "sm" | "md";
}) {
  const { installed } = useDirectorHarnesses(status.spaceId);
  const options = [
    ...installed.map((h) => ({ value: h.id, label: h.label })),
    ...(installed.some((h) => h.id === status.harness)
      ? []
      : [{ value: status.harness, label: status.harness }]),
  ];
  return (
    <Select
      className={className}
      label="Director harness"
      value={status.harness}
      options={options}
      disabled={save.isPending}
      {...(size ? { size } : {})}
      onValueChange={(harness) =>
        harness !== status.harness &&
        save.mutate({ harness, model: null, modelOptions: {}, permissionMode: null })
      }
    />
  );
}

/** The model Director runs on, with the picker its harness has: the any-model list, or the harness's own models. */
export function DirectorModelPicker({
  status,
  save,
  presentation = "row",
}: {
  status: DirectorStatus;
  save: Settings;
  presentation?: "row" | "chip";
}) {
  const { installed } = useDirectorHarnesses(status.spaceId);
  const harness = installed.find((h) => h.id === status.harness);
  if (!status.spaceId || !harness) return null;
  if (harness.capabilities.anyModel)
    return (
      <ModelPicker
        className="!bg-sheet"
        label="Director model"
        spaceId={status.spaceId}
        value={status.model}
        defaultLabel={`${harness.label}'s default`}
        presentation={presentation === "chip" ? "field" : "row"}
        onChange={(model) => save.mutate({ model, modelOptions: {} })}
      />
    );
  return (
    <HarnessModelPicker
      presentation="row"
      label="Director model"
      spaceId={status.spaceId}
      harness={harness}
      value={status.model}
      options={fromStored(status.modelOptions)}
      onChange={(model, modelOptions) =>
        save.mutate({ model: model === "default" ? null : model, modelOptions: toStored(modelOptions) })
      }
    />
  );
}
