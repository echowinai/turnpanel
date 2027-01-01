import { useQueryClient } from "@tanstack/react-query";
import {
  DIRECTOR_DEFAULT_NAME,
  DIRECTOR_DEFAULTS,
  DIRECTOR_LIMITS,
  type DirectorStatus,
  directorTools,
} from "@turnpanel/api";
import { useState } from "react";
import { toolKey, useTool } from "../api/hooks";
import { Button, field } from "../design/button";
import { Outcome, Select, SettingRow, SettingsList } from "../design/kit";
import { HarnessModelPicker } from "../models/HarnessModelPicker";
import { ModelPicker } from "../models/ModelPicker";
import type { useDirectorAction } from "./useDirector";

type Settings = ReturnType<typeof useDirectorAction<"director.settings.set">>;

const money = (usd: number) => `$${usd.toFixed(2)}`;

/** Heartbeat choices in minutes (director.md section 6): off, then 15 minutes up to a day. */
export const HEARTBEATS = [15, 30, 60, 120, 240, 480, 720, 1440];
/** How long Director waits before answering the person's own jobs (director.md section 5). */
export const ANSWER_AFTER = [0, 5, 10, 15, 30, 60, 120, 240];

export const minutesWords = (m: number) =>
  m === 0
    ? "Right away"
    : m < 60
      ? `${m} minutes`
      : m % 60 === 0
        ? `${m / 60} ${m === 60 ? "hour" : "hours"}`
        : `${m} minutes`;

const NONE = "none";

/** Choices plus the current value when it isn't one of them (set from elsewhere), so the select never lies. */
function choices(values: readonly number[], current: number | null, off: string) {
  const all =
    current !== null && !values.includes(current) ? [...values, current].sort((a, b) => a - b) : values;
  return [{ value: NONE, label: off }, ...all.map((m) => ({ value: String(m), label: minutesWords(m) }))];
}

/** Director keeps model options as words; a switch is "true" or "false". */
const fromStored = (o: Record<string, string>): Record<string, string | boolean> =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === "true" ? true : v === "false" ? false : v]));
const toStored = (o: Record<string, string | boolean>): Record<string, string> =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));

/** The harnesses installed in the Director space, which is where Director runs (director.md section 2). */
export function useDirectorHarnesses(spaceId: string | undefined, checkUpdates = false) {
  const list = useTool("harnesses.list", checkUpdates ? { checkUpdates } : {}, {
    space: spaceId ?? "",
    enabled: Boolean(spaceId),
  });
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
  compact = false,
}: {
  status: DirectorStatus;
  save: Settings;
  presentation?: "row" | "chip";
  compact?: boolean;
}) {
  const { installed } = useDirectorHarnesses(status.spaceId);
  const harness = installed.find((h) => h.id === status.harness);
  if (!status.spaceId || !harness) return null;
  if (harness.capabilities.anyModel)
    return (
      <ModelPicker
        compactRow={compact}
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
      showHarnessLabel={!compact}
      compactRow={compact}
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

/** How often Director wakes by itself (director.md section 6), saved when chosen. */
export function HeartbeatSelect({
  status,
  save,
  className = "",
}: {
  status: DirectorStatus;
  save: Settings;
  className?: string;
}) {
  const { min, max } = DIRECTOR_LIMITS.heartbeatMinutes;
  return (
    <Select
      className={className}
      label="Heartbeat"
      value={status.heartbeatMinutes === null ? NONE : String(status.heartbeatMinutes)}
      options={choices(
        HEARTBEATS.filter((m) => m >= min && m <= max),
        status.heartbeatMinutes,
        "Off",
      ).map((o) => (o.value === String(DIRECTOR_DEFAULTS.heartbeatMinutes) ? { ...o, hint: "Default" } : o))}
      disabled={save.isPending}
      onValueChange={(v) => save.mutate({ heartbeatMinutes: v === NONE ? null : Number(v) })}
    />
  );
}

/** How long Director waits before answering the person's own jobs (director.md section 5), saved when chosen. */
export function AnswerAfterSelect({
  status,
  save,
  className = "",
}: {
  status: DirectorStatus;
  save: Settings;
  className?: string;
}) {
  return (
    <Select
      className={className}
      label="Answer my own jobs' requests after"
      value={status.answerAfterMinutes === null ? NONE : String(status.answerAfterMinutes)}
      options={choices(ANSWER_AFTER, status.answerAfterMinutes, "Never")}
      disabled={save.isPending}
      onValueChange={(v) => save.mutate({ answerAfterMinutes: v === NONE ? null : Number(v) })}
    />
  );
}

/** The monthly cap: a number of dollars or none, with this month's spend beside it. */
export function Budget({
  status,
  save,
}: {
  status: DirectorStatus;
  save: ReturnType<typeof useDirectorAction<"director.settings.set">>;
}) {
  const saved = status.budget.capUsd === null ? "" : String(status.budget.capUsd);
  const [text, setText] = useState<string | null>(null);
  const shown = text ?? saved;
  const value = shown.trim() === "" ? null : Number(shown);
  const { min, max } = DIRECTOR_LIMITS.budgetUsdMonth;
  const invalid = value !== null && (!Number.isFinite(value) || value < min || value > max);
  const dirty = shown.trim() !== saved;
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (invalid || !dirty) return;
        save.mutate({ budgetUsdMonth: value }, { onSuccess: () => setText(null) });
      }}
    >
      <SettingsList label="Budget">
        <SettingRow
          label="Monthly budget"
          hint={`Spent this month: ${money(status.budget.spentUsd)}. Leave empty for no limit.`}
        >
          <span className="text-ui text-ink-muted">$</span>
          <input
            type="number"
            inputMode="decimal"
            aria-label="Monthly budget in dollars"
            placeholder="No limit"
            min={min}
            max={max}
            step="any"
            className={`${field} !w-32`}
            value={shown}
            onChange={(e) => setText(e.target.value)}
          />
          <Button type="submit" size="sm" variant="primary" disabled={!dirty || invalid || save.isPending}>
            Save
          </Button>
        </SettingRow>
      </SettingsList>
      {invalid ? (
        <Outcome error={new Error(`Enter a budget from $${min} to $${max}, or leave it empty.`)} />
      ) : null}
    </form>
  );
}

/**
 * What the person calls their Director (director.md section 10): a text field saved with `director.settings.set`.
 * Empty goes back to "Director". `onSaved` runs after a save, or at once when nothing changed.
 */
export function DirectorNameField({
  status,
  save,
  submitLabel = "Save",
  onSaved,
}: {
  status: DirectorStatus;
  save: Settings;
  submitLabel?: string;
  onSaved?: () => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const shown = text ?? status.name;
  const { max } = DIRECTOR_LIMITS.name;
  const dirty =
    shown.trim() !== status.name && !(shown.trim() === "" && status.name === DIRECTOR_DEFAULT_NAME);
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!dirty) {
          onSaved?.();
          return;
        }
        save.mutate(
          { name: shown.trim() || null },
          {
            onSuccess: () => {
              setText(null);
              onSaved?.();
            },
          },
        );
      }}
    >
      <input
        type="text"
        aria-label="Director's name"
        placeholder={DIRECTOR_DEFAULT_NAME}
        maxLength={max}
        className={`${field} !w-56`}
        value={shown}
        onChange={(e) => setText(e.target.value)}
      />
      <Button
        type="submit"
        size="sm"
        variant="primary"
        disabled={save.isPending || (!dirty && !onSaved)}
        aria-label={submitLabel === "Save" ? "Save name" : undefined}
      >
        {submitLabel}
      </Button>
    </form>
  );
}

export function PublicReadRules({ status, save }: { status: DirectorStatus; save: Settings }) {
  const client = useQueryClient();
  const spaces = useTool("spaces.list", {});
  const options = (spaces.data?.items ?? [])
    .filter((s) => !s.archivedAt && s.kind !== "director")
    .map((s) => ({ label: s.name, value: s.id }));
  return (
    <PublicReadEditor
      rules={status.publicReads ?? []}
      options={options}
      busy={save.isPending}
      onSave={(publicReads, done) =>
        save.mutate(
          { publicReads: { revision: status.publicReadsRevision ?? 0, rules: publicReads } },
          {
            onSuccess: done,
            onError: (error) => {
              if (error.code === "conflict")
                void client.invalidateQueries({ queryKey: toolKey("director.get", null, {}) });
            },
          },
        )
      }
    />
  );
}

export function PublicReadEditor({
  rules,
  options,
  busy,
  onSave,
}: {
  rules: directorTools.PublicReads;
  options: { value: string; label: string }[];
  busy: boolean;
  onSave: (rules: directorTools.PublicReads, done: () => void) => void;
}) {
  const [spaceId, setSpace] = useState("");
  const [url, setUrl] = useState("");
  const origin = url.trim();
  const valid = directorTools.publicReadOrigin.safeParse(origin).success;
  const duplicate = rules.some((r) => r.origin === origin && r.spaceId === spaceId);
  const ready = valid && options.some((o) => o.value === spaceId) && !duplicate && !busy && rules.length < 32;
  return (
    <div className="flex flex-col gap-3">
      {rules.length ? (
        <SettingsList label="Allowed sites">
          {rules.map((rule, i) => (
            <SettingRow
              key={rule.spaceId + rule.origin}
              label={<span className="break-all">{rule.origin}</span>}
              hint={options.find((o) => o.value === rule.spaceId)?.label ?? rule.spaceId}
            >
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  onSave(
                    rules.filter((_, j) => j !== i),
                    () => {},
                  )
                }
              >
                Revoke
              </Button>
            </SettingRow>
          ))}
        </SettingsList>
      ) : (
        <p className="text-ui text-ink-muted">No sites allowed yet.</p>
      )}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) onSave([...rules, { spaceId, origin }], () => setUrl(""));
        }}
      >
        <Select
          label="Space"
          value={spaceId}
          options={[{ value: "", label: "Choose a space" }, ...options]}
          onValueChange={setSpace}
          disabled={busy}
        />
        <input
          aria-label="HTTPS origin"
          className={`${field} min-w-0 flex-1 basis-52`}
          value={url}
          placeholder="https://docs.example.org"
          onChange={(e) => setUrl(e.target.value)}
          disabled={busy}
        />
        <Button size="sm" type="submit" variant="primary" disabled={!ready}>
          Allow reads
        </Button>
      </form>
      <p role="status" className="text-ui text-ink-muted">
        {rules.length >= 32
          ? "Revoke a site to add another."
          : duplicate
            ? "Already allowed in this space."
            : origin && !valid
              ? "Enter a lowercase HTTPS origin without a path, port or wildcard."
              : "Each rule stays on until revoked. It covers anonymous web fetches only. Redirects, queries and signed-in browser tabs are excluded."}
      </p>
    </div>
  );
}
