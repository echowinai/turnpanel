import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useCan } from "../api/capabilities";
import { useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { Button } from "../design/button";
import { Check, Outcome, Select, SettingRow, SettingsList, Switch } from "../design/kit";
import type { HarnessInfo } from "../harnesses/harness";
import { useSpace } from "../spaces/SpaceLayout";

type SpaceSettings = ToolOutput<"space.settings.get">;
type AllowList = NonNullable<SpaceSettings["subagentHarnesses"]>;
type Models = AllowList[number]["models"];

const rowSelect = "!bg-sheet sm:!w-56";

/** The models of one harness a person can choose from: TurnPanel's for harnesses that take any, else its own. */
function useModelChoices(harness: HarnessInfo, spaceId: string): { id: string; name: string }[] {
  const own = useTool(
    "harnesses.models",
    { harness: harness.id },
    { space: spaceId, staleTime: 60_000, enabled: !harness.capabilities.anyModel },
  );
  const turnpanel = useTool(
    "models.list",
    { spaceId },
    { staleTime: 60_000, enabled: harness.capabilities.anyModel },
  );
  return harness.capabilities.anyModel
    ? (turnpanel.data?.items ?? [])
        .filter((m) => m.state !== "download_failed")
        .map((m) => ({ id: m.id, name: m.name }))
    : (own.data?.items ?? []).map((m) => ({ id: m.id, name: m.label }));
}

function HarnessRow({
  harness,
  spaceId,
  models,
  disabled,
  onChange,
}: {
  harness: HarnessInfo;
  spaceId: string;
  /** Null: the harness is not allowed. */
  models: Models | null;
  disabled: boolean;
  onChange: (models: Models | null) => void;
}) {
  const choices = useModelChoices(harness, spaceId);
  const chosen = Array.isArray(models) ? models : [];
  const names = new Map(choices.map((m) => [m.id, m.name]));
  const ids = [...choices.map((m) => m.id), ...chosen.filter((id) => !names.has(id))];
  return (
    <div className="flex flex-col gap-2 px-4 py-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
        <Check
          label={harness.label}
          checked={models !== null}
          disabled={disabled}
          onCheckedChange={(on) => onChange(on ? "all" : null)}
        />
        {models !== null ? (
          <Select
            className={rowSelect}
            label={`Models for ${harness.label}`}
            value={models === "all" ? "all" : "chosen"}
            options={[
              { value: "all", label: "All models" },
              { value: "chosen", label: "Chosen models" },
            ]}
            disabled={disabled}
            onValueChange={(v) => onChange(v === "all" ? "all" : chosen)}
          />
        ) : null}
      </div>
      {Array.isArray(models) ? (
        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0 pl-8">
          <legend className="sr-only">{`Models allowed on ${harness.label}`}</legend>
          {ids.length === 0 ? (
            <span className="text-micro text-ink-subtle">No models to choose from yet.</span>
          ) : null}
          {ids.map((id) => (
            <Check
              key={id}
              label={names.get(id) ?? id}
              checked={models.includes(id)}
              disabled={disabled}
              onCheckedChange={(on) => onChange(on ? [...models, id] : models.filter((m) => m !== id))}
            />
          ))}
        </fieldset>
      ) : null}
    </div>
  );
}

/**
 * Which harnesses and models agents in the space may start sub-agents on with `jobs.start` (jobs.md section 3).
 * People starting jobs from the UI are not limited by it, and neither are a harness's own built-in sub-agents.
 */
export function SubAgentSettings({ settings }: { settings: SpaceSettings }) {
  const space = useSpace();
  const client = useQueryClient();
  const mayEdit = useCan(space)("space.settings.set");
  const harnesses = useTool("harnesses.list", {}, { space: space.id });
  const save = useToolMutation("space.settings.set", {
    space: space.id,
    onSuccess: () => void client.invalidateQueries({ queryKey: ["tool", "space.settings.get"] }),
  });
  const saved = settings.subagentHarnesses;
  const [list, setList] = useState<AllowList | null>(saved);
  const installed = (harnesses.data?.items ?? []).filter((h) => h.installed);
  const dirty = JSON.stringify(list) !== JSON.stringify(saved);
  const incomplete = (list ?? []).some((e) => Array.isArray(e.models) && e.models.length === 0);
  const modelsOf = (id: string): Models | null => list?.find((e) => e.harness === id)?.models ?? null;
  const setModels = (id: string, models: Models | null) =>
    setList(
      (list ?? []).filter((e) => e.harness !== id).concat(models === null ? [] : [{ harness: id, models }]),
    );
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && !incomplete) save.mutate({ subagentHarnesses: list });
      }}
    >
      <SettingsList label="Sub-agents">
        <SettingRow
          label="Any installed harness and model"
          hint="Agents can start a sub-agent on anything installed here. Turn it off to choose which."
        >
          <Switch
            label="Any installed harness and model"
            checked={list === null}
            disabled={!mayEdit}
            onCheckedChange={(any) =>
              setList(any ? null : installed.map((h) => ({ harness: h.id, models: "all" as const })))
            }
          />
        </SettingRow>
        {list !== null
          ? installed.map((h) => (
              <HarnessRow
                key={h.id}
                harness={h}
                spaceId={space.id}
                models={modelsOf(h.id)}
                disabled={!mayEdit}
                onChange={(m) => setModels(h.id, m)}
              />
            ))
          : null}
      </SettingsList>
      {mayEdit ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" variant="primary" disabled={!dirty || incomplete || save.isPending}>
            Save
          </Button>
          {dirty ? (
            <Button variant="ghost" disabled={save.isPending} onClick={() => setList(saved)}>
              Discard
            </Button>
          ) : null}
        </div>
      ) : null}
      <Outcome
        error={save.error}
        done={
          incomplete
            ? "Pick at least one model, or choose All models."
            : dirty
              ? "Unsaved changes."
              : save.isSuccess
                ? "Saved."
                : undefined
        }
      />
    </form>
  );
}
