import { ArrowTopRightOnSquareIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { ALWAYS_ALLOW_WARNING, alwaysAllowConfirmed, rememberAlwaysAllow } from "../composer/always-allow";
import { Button } from "../design/button";
import {
  ConfirmDialog,
  Group,
  Loaded,
  Outcome,
  Select,
  SettingRow,
  SettingsList,
  SettingsSkeleton,
  Switch,
} from "../design/kit";
import type { HarnessInfo } from "../harnesses/harness";
import { HarnessModelPicker } from "../models/HarnessModelPicker";
import { ModelPicker } from "../models/ModelPicker";
import { BackgroundAgentSummary } from "../models-page/BackgroundAgentPicker";
import { useSpace } from "../spaces/SpaceLayout";
import { BACKGROUND_AGENT_SECTION } from "./background-agent-link";
import { SubAgentSettings } from "./SubAgentSettings";

type SpaceSettings = ToolOutput<"space.settings.get">;
type ByDefault = NonNullable<SpaceSettings["defaultHarnessModel"]>;
type ModelFields = Pick<SpaceSettings, "fallbackModel"> & { byDefault: ByDefault };

const rowSelect = "!bg-sheet sm:!w-56";
const PI: ByDefault = { harness: "pi", model: null };

const sameDefault = (a: ByDefault, b: ByDefault) =>
  a.harness === b.harness &&
  (a.model ?? null) === (b.model ?? null) &&
  JSON.stringify(a.modelOptions ?? {}) === JSON.stringify(b.modelOptions ?? {});

/**
 * The space's default harness and model (where a job starts when it names neither), a fallback for when a model's
 * node is offline.
 */
function DefaultModels({ settings }: { settings: SpaceSettings }) {
  const space = useSpace();
  const client = useQueryClient();
  const can = useCan(space);
  const models = useTool("models.list", { spaceId: space.id });
  const harnesses = useTool("harnesses.list", {}, { space: space.id });
  const save = useToolMutation("space.settings.set", {
    space: space.id,
    onSuccess: () => void client.invalidateQueries({ queryKey: ["tool", "space.settings.get"] }),
  });
  const saved: ModelFields = {
    byDefault: settings.defaultHarnessModel ?? PI,
    fallbackModel: settings.fallbackModel,
  };
  const [form, setForm] = useState<ModelFields>(saved);
  const mayEdit = can("space.settings.set");
  const dirty =
    !sameDefault(form.byDefault, saved.byDefault) ||
    (form.fallbackModel ?? null) !== (saved.fallbackModel ?? null);
  const available = (models.data?.items ?? []).filter((m) => m.state !== "download_failed");
  const modelOptions = (key: "fallbackModel") => [
    { value: "", label: "None" },
    ...available.map((m) => ({ value: m.id, label: m.nodeName ? `${m.name} on ${m.nodeName}` : m.name })),
    ...(form[key] && !available.some((m) => m.id === form[key])
      ? [{ value: form[key] ?? "", label: form[key] ?? "" }]
      : []),
  ];
  const installed = (harnesses.data?.items ?? []).filter((h) => h.installed);
  const harness: HarnessInfo | undefined = installed.find((h) => h.id === form.byDefault.harness);
  const harnessOptions = [
    ...installed.map((h) => ({ value: h.id, label: h.label })),
    ...(installed.some((h) => h.id === form.byDefault.harness)
      ? []
      : [{ value: form.byDefault.harness, label: form.byDefault.harness }]),
  ];
  const setByDefault = (byDefault: ByDefault) => setForm({ ...form, byDefault });
  const pick = (key: "fallbackModel", label: string, hint: string) => (
    <SettingRow label={label} hint={hint}>
      <Select
        className={rowSelect}
        label={label}
        value={form[key] ?? ""}
        options={modelOptions(key)}
        disabled={!mayEdit}
        onValueChange={(v) => setForm({ ...form, [key]: v || null })}
      />
    </SettingRow>
  );
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!dirty) return;
        const { byDefault, ...rest } = form;
        save.mutate({ ...rest, defaultHarnessModel: sameDefault(byDefault, PI) ? null : byDefault });
      }}
    >
      <SettingsList label="Chat defaults">
        <SettingRow
          label="Chat agent and model"
          hint="New chats use your last available selection first, then this space default. You can choose an agent and model for each chat."
        >
          <div className="flex w-full flex-col gap-2 sm:w-56">
            <Select
              className={rowSelect}
              label="Default chat agent"
              value={form.byDefault.harness}
              options={harnessOptions}
              disabled={!mayEdit}
              // Another harness has other models: it starts on its own default until one is picked.
              onValueChange={(v) => setByDefault({ harness: v, model: null })}
            />
            {harness ? (
              harness.capabilities.anyModel ? (
                <ModelPicker
                  className="!bg-sheet"
                  label="Default chat model"
                  spaceId={space.id}
                  value={form.byDefault.model}
                  defaultLabel={`${harness.label}'s default`}
                  onChange={(id) => setByDefault({ harness: harness.id, model: id })}
                />
              ) : mayEdit ? (
                <HarnessModelPicker
                  presentation="row"
                  label="Default chat model"
                  spaceId={space.id}
                  harness={harness}
                  value={form.byDefault.model}
                  options={form.byDefault.modelOptions}
                  onChange={(id, options) =>
                    setByDefault({
                      harness: harness.id,
                      model: id === "default" ? null : id,
                      ...(Object.keys(options).length > 0 ? { modelOptions: options } : {}),
                    })
                  }
                />
              ) : (
                <span className="text-ui text-ink-muted">{form.byDefault.model ?? "Its own default"}</span>
              )
            ) : null}
          </div>
        </SettingRow>
        {pick("fallbackModel", "Fallback model", "Used when a job's model is on an offline node.")}
      </SettingsList>
      {mayEdit ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" variant="primary" disabled={!dirty || save.isPending}>
            Save
          </Button>
          {dirty ? (
            <Button variant="ghost" disabled={save.isPending} onClick={() => setForm(saved)}>
              Discard
            </Button>
          ) : null}
        </div>
      ) : null}
      <Outcome error={save.error} done={dirty ? "Unsaved changes." : save.isSuccess ? "Saved." : undefined} />
    </form>
  );
}

/** Models in a space: the default harness and model, the fallback and background model, and permission modes per harness. */
export function ModelsSettings() {
  const space = useSpace();
  const { hash } = useLocation();
  const backgroundSection = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (hash !== `#${BACKGROUND_AGENT_SECTION}`) return;
    backgroundSection.current?.focus({ preventScroll: true });
    backgroundSection.current?.scrollIntoView?.({ block: "nearest" });
  }, [hash, space.id]);
  const client = useQueryClient();
  const can = useCan(space);
  const harnesses = useTool("harnesses.list", {}, { space: space.id });
  const settings = useTool("space.settings.get", {}, { space: space.id });
  const setMode = useToolMutation("harnesses.setPermissionMode", {
    space: space.id,
    onSuccess: () => void client.invalidateQueries({ queryKey: toolKey("harnesses.list", space.id) }),
  });
  const saveSettings = useToolMutation("space.settings.set", {
    space: space.id,
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["tool", "space.settings.get"] });
      void client.invalidateQueries({ queryKey: toolKey("harnesses.list", space.id) });
    },
  });
  /** A space's starting mode that acts without asking is confirmed once per space (ticket #133). */
  const [confirming, setConfirming] = useState<{ harness: string; mode: string; label: string } | null>(null);
  const scope = `space:${space.id}`;
  const chooseMode = (h: HarnessInfo, id: string) => {
    const mode = h.permissionModes.find((m) => m.id === id);
    if (mode?.risk === "high" && !alwaysAllowConfirmed(scope))
      setConfirming({ harness: h.id, mode: id, label: mode.label });
    else setMode.mutate({ harness: h.id, mode: id });
  };
  return (
    <>
      <div id={BACKGROUND_AGENT_SECTION} ref={backgroundSection} tabIndex={-1}>
        <Group
          title="Background agent"
          note="Runs automatic upkeep for shared memories and skills in this space. Managed across all spaces in Settings > Models."
        >
          <BackgroundAgentSummary spaceId={space.id} />
        </Group>
      </div>
      <Group
        title="Chat defaults"
        actions={
          <Link
            to="/settings/models?tab=providers"
            className="inline-flex items-center gap-1 text-micro font-medium text-splash-ink hover:underline"
          >
            <span>Providers & custom models</span>
            <ArrowTopRightOnSquareIcon className="size-3.5" aria-hidden="true" />
          </Link>
        }
      >
        <Loaded
          query={settings}
          label="Loading model settings"
          skeleton={<SettingsSkeleton label="Loading model settings" rows={4} />}
        >
          {(d) => <DefaultModels settings={d} />}
        </Loaded>
      </Group>
      <Group
        title="Sub-agents"
        note="Which harnesses and models agents may start sub-agents on. It doesn't limit people starting jobs, or a harness's own built-in sub-agents."
      >
        <Loaded
          query={settings}
          label="Loading sub-agent settings"
          skeleton={<SettingsSkeleton label="Loading sub-agent settings" rows={1} />}
        >
          {(d) => <SubAgentSettings settings={d} />}
        </Loaded>
      </Group>
      <Group
        title="Permission modes"
        note="What each harness may do without asking. Changes apply to jobs started from now on and are audited."
      >
        <Loaded
          query={harnesses}
          label="Loading harnesses"
          skeleton={<SettingsSkeleton label="Loading harnesses" rows={2} />}
          empty="No harness is installed."
          isEmpty={(d) => d.items.filter((h) => h.installed).length === 0}
        >
          {(d) => (
            <SettingsList label="Permission modes">
              {settings.data ? (
                <SettingRow
                  label="Allow Always allow"
                  hint={
                    settings.data.alwaysAllow
                      ? "People may choose a mode that runs commands and edits files without asking."
                      : "No job here may run commands and edit files without asking."
                  }
                >
                  <Switch
                    label="Allow Always allow"
                    checked={settings.data.alwaysAllow}
                    disabled={!can("space.settings.set") || saveSettings.isPending}
                    onCheckedChange={(alwaysAllow) => saveSettings.mutate({ alwaysAllow })}
                  />
                </SettingRow>
              ) : null}
              {d.items
                .filter((h) => h.installed)
                .map((h) => {
                  const mode = h.permissionModes.find((m) => m.id === h.permissionMode);
                  return (
                    <SettingRow key={h.id} label={h.label} hint={mode?.description}>
                      {can("harnesses.setPermissionMode") ? (
                        <Select
                          className={rowSelect}
                          label={`Permission mode for ${h.label}`}
                          value={h.permissionMode}
                          options={h.permissionModes.map((m) => ({ value: m.id, label: m.label }))}
                          disabled={setMode.isPending}
                          onValueChange={(v) => chooseMode(h, v)}
                        />
                      ) : (
                        <span className="text-ui text-ink-muted">{mode?.label}</span>
                      )}
                    </SettingRow>
                  );
                })}
            </SettingsList>
          )}
        </Loaded>
        <Outcome error={setMode.error ?? saveSettings.error} />
      </Group>
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(o) => {
          if (!o) setConfirming(null);
        }}
        title="Start jobs in Always allow?"
        confirmLabel="Use this mode"
        onConfirm={() => {
          if (confirming) {
            rememberAlwaysAllow(scope);
            setMode.mutate({ harness: confirming.harness, mode: confirming.mode });
          }
          setConfirming(null);
        }}
      >
        <p className="text-ui text-ink">{ALWAYS_ALLOW_WARNING}</p>
      </ConfirmDialog>
    </>
  );
}
