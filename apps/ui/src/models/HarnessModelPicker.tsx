import { CheckIcon } from "@heroicons/react/16/solid";
import { ChevronUpIcon, CpuChipIcon } from "@heroicons/react/24/outline";
import type { ModelOptions } from "@turnpanel/api";
import { RadioGroup as RadixRadioGroup } from "radix-ui";
import { useId, useState } from "react";
import { useTool } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { COMPOSER_MODEL_CHIP } from "../composer/faces";
import { floatLayer } from "../design/button";
import { ErrorBlock, RadioGroup, RowsSkeleton, Select, Switch } from "../design/kit";
import type { HarnessInfo } from "../harnesses/harness";

import { ModelPickerSurface, useModelPickerSheet } from "./ModelPickerSurface";

export type HarnessModel = ToolOutput<"harnesses.models">["items"][number];
type HarnessModelOption = HarnessModel["options"][number];

const ring =
  "focus-visible:outline-none focus-visible:shadow-[0_0_0_1px_var(--color-splash),0_0_0_4px_color-mix(in_oklab,var(--color-splash)_28%,transparent)]";

const MODEL_TILE = (selected: boolean): string =>
  `flex h-full min-w-0 flex-col justify-center gap-0.5 rounded-sm border px-2.5 py-1.5 text-left transition-[background-color,border-color,box-shadow] duration-[140ms] focus:outline-none focus-visible:ring-2 focus-visible:ring-sky/40 pointer-coarse:min-h-11 ${
    selected ? "border-accent/35 bg-accent/10" : "border-line bg-well/45 hover:bg-wash"
  }`;

/** The model "Default" stands for, in words: the harness's own answer, else the model it marks, else the word. */
export function harnessModelLabel(items: readonly HarnessModel[], id: string | null): string {
  const found = id ? items.find((m) => m.id === id) : undefined;
  if (found && !(found.id === "default" && found.resolvesTo)) return found.label;
  if (found?.resolvesTo) return found.resolvesTo;
  if (id && id !== "default") return id;
  const marked = items.find((m) => m.isDefault && m.id !== "default");
  return marked?.label ?? "Default";
}

/** The value each option has now: what was chosen if the model still offers it, else the option's default. */
export function optionValue(option: HarnessModelOption, chosen: ModelOptions | undefined): string | boolean {
  const stored = chosen?.[option.id];
  if (option.kind === "boolean") return typeof stored === "boolean" ? stored : option.default;
  if (typeof stored === "string" && option.choices.some((c) => c.id === stored)) return stored;
  return (option.choices.find((c) => c.isDefault) ?? option.choices[0])?.id ?? "";
}

/** The chosen options a model actually has: the rest are dropped when the model changes. */
export function optionsFor(model: HarnessModel | undefined, chosen: ModelOptions | undefined): ModelOptions {
  const out: ModelOptions = {};
  for (const option of model?.options ?? []) {
    const stored = chosen?.[option.id];
    if (stored === undefined) continue;
    const valid =
      option.kind === "boolean"
        ? typeof stored === "boolean"
        : typeof stored === "string" && option.choices.some((c) => c.id === stored);
    if (valid) out[option.id] = stored;
  }
  return out;
}

/**
 * The model picker for a harness with its own models (`capabilities.anyModel` false), v1's tool model chip: the
 * harness's models from `harnesses.models`, one row each, and under them the chosen model's options (effort and
 * the like) drawn from what the model advertises. `value` null means the harness's default. Every change calls
 * `onChange` with the model and its options; on desktop the list stays open so an effort can follow the model.
 */
export function HarnessModelPicker({
  spaceId,
  harness,
  value,
  options,
  onChange,
  presentation = "chip",
  showHarnessLabel = true,
  label = "Model",
  segmentedEffort = false,
}: {
  spaceId: string;
  harness: HarnessInfo;
  value: string | null;
  options?: ModelOptions;
  onChange: (model: string, options: ModelOptions) => void;
  presentation?: "chip" | "row" | "tiles";
  showHarnessLabel?: boolean;
  label?: string;
  segmentedEffort?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const inlineTiles = presentation === "tiles";
  const sheet = useModelPickerSheet(inlineTiles ? "row" : presentation);
  const baseId = useId();
  const models = useTool("harnesses.models", { harness: harness.id }, { space: spaceId, staleTime: 60_000 });
  const items = models.data?.items ?? [];
  // Custom models run only where a harness takes TurnPanel's models (Pi), so here they are named, not offered.
  const custom = useTool(
    "models.list",
    { spaceId, kind: "provider" },
    { enabled: open || inlineTiles, staleTime: 60_000, retry: false },
  ).data?.items.length;
  // Asking again after an empty answer (a sign-in just finished): the old "sign in" note is no longer true.
  const asking = models.isFetching && items.length === 0;
  const current = value ?? models.data?.defaultModel ?? items.find((m) => m.isDefault)?.id ?? null;
  const chosen = current ? items.find((m) => m.id === current) : undefined;
  const shown = models.isPending && value === null ? "Default" : harnessModelLabel(items, current);

  const pickModel = (id: string) => {
    const model = items.find((m) => m.id === id);
    onChange(id, optionsFor(model, options));
    if (sheet) setOpen(false);
  };
  const setOption = (id: string, next: string | boolean) => {
    if (!current) return;
    onChange(current, { ...optionsFor(chosen, options), [id]: next });
  };

  const renderOptions = (inPopover: boolean) =>
    chosen && chosen.options.length > 0 ? (
      <div className={inPopover ? "flex flex-col gap-2" : "flex flex-wrap items-center gap-x-4 gap-y-2"}>
        {inPopover ? <p className="px-1 text-micro font-semibold text-ink-subtle">Options</p> : null}
        {chosen.options.map((option) => {
          const now = optionValue(option, options);
          const labelId = `${baseId}-${option.id}`;
          if (option.kind === "boolean") {
            return (
              <div
                key={option.id}
                className={
                  inPopover
                    ? "flex min-h-9 items-center justify-between gap-3 px-1"
                    : "flex items-center gap-2.5"
                }
              >
                <span id={labelId} className="text-ui text-ink">
                  {option.label}
                </span>
                <Switch
                  label={option.label}
                  checked={now === true}
                  onCheckedChange={(on) => setOption(option.id, on)}
                />
              </div>
            );
          }
          const isReasoningStrip = segmentedEffort && option.id === "effort";
          const choices = option.choices.map((c) => ({ value: c.id, label: c.label }));
          return (
            <div
              key={option.id}
              className={
                inPopover
                  ? "flex min-w-0 flex-col gap-1 px-1"
                  : "flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1"
              }
            >
              <span id={labelId} className="text-micro font-semibold text-ink-subtle">
                {option.label}
              </span>
              {choices.length <= 4 || isReasoningStrip ? (
                <RadioGroup
                  variant="segmented"
                  label={option.label}
                  value={String(now)}
                  options={choices}
                  onValueChange={(v) => setOption(option.id, v)}
                  className={
                    isReasoningStrip
                      ? "max-w-full flex-wrap [&>button]:px-2.5 coarse:[&>button]:h-11 [&>button[data-state=checked]]:bg-indigo/15 [&>button[data-state=checked]]:text-swatch-violet-ink"
                      : "max-w-full flex-wrap"
                  }
                />
              ) : (
                <Select
                  size="sm"
                  contentLayer={inPopover && sheet ? "z-[132]" : undefined}
                  label={option.label}
                  value={String(now)}
                  options={choices}
                  onValueChange={(v) => setOption(option.id, v)}
                />
              )}
            </div>
          );
        })}
      </div>
    ) : null;

  if (inlineTiles) {
    return (
      <div className="@container flex flex-col gap-2.5">
        {models.isPending || asking ? (
          <RowsSkeleton label="Loading models" rows={2} />
        ) : models.isError ? (
          <ErrorBlock error={models.error} onRetry={() => void models.refetch()} />
        ) : items.length === 0 ? (
          <p className="text-ui text-ink-muted">
            {harness.label} hasn't listed its models yet. It starts on its own default.
          </p>
        ) : (
          <RadixRadioGroup.Root
            aria-label={label}
            value={current ?? ""}
            onValueChange={pickModel}
            className="grid grid-cols-[repeat(auto-fit,minmax(min(8.5rem,100%),1fr))] gap-1.5"
          >
            {items.map((m) => {
              const selected = m.id === current;
              return (
                <RadixRadioGroup.Item key={m.id} value={m.id} className={MODEL_TILE(selected)}>
                  <span className="flex w-full items-center gap-2 text-ui font-semibold text-ink">
                    <span className="min-w-0 flex-1 truncate">{m.label}</span>
                    {selected ? (
                      <CheckIcon aria-hidden="true" className="size-4 shrink-0 text-accent-deep" />
                    ) : null}
                  </span>
                  {m.resolvesTo ? (
                    <span className="block truncate text-micro text-ink-subtle">{m.resolvesTo}</span>
                  ) : null}
                </RadixRadioGroup.Item>
              );
            })}
          </RadixRadioGroup.Root>
        )}
        {renderOptions(false)}
        {models.data?.note && !asking ? (
          <p className="text-micro text-ink-subtle">{models.data.note}</p>
        ) : null}
        {custom ? (
          <p className="text-micro text-ink-subtle">
            {custom === 1 ? "1 custom model is" : `${custom} custom models are`} available in Pi.
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <ModelPickerSurface
      open={open}
      onOpenChange={setOpen}
      sheet={sheet}
      label={label}
      popoverClassName={`${floatLayer} pop-in z-[60] flex max-h-[min(29rem,var(--radix-popover-content-available-height))] w-[min(20rem,calc(100vw-1rem))] flex-col gap-3 overflow-y-auto rounded-md p-2`}
      trigger={
        presentation === "chip" ? (
          <button
            type="button"
            aria-label={`${label}: ${shown}`}
            title={`${harness.label}: ${shown}`}
            className={`${COMPOSER_MODEL_CHIP} ${open ? "!bg-wash !text-ink" : ""}`}
          >
            <CpuChipIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
            <span className="truncate">{shown}</span>
            <ChevronUpIcon
              aria-hidden="true"
              className="hidden h-3.5 w-3.5 shrink-0 text-ink-subtle @min-[640px]/composer:block"
            />
          </button>
        ) : (
          <button
            type="button"
            aria-label={`${label}: ${shown}`}
            className="flex h-10 w-full min-w-0 items-center gap-2 rounded-sm bg-well px-3 text-ui text-ink transition-[background-color,transform] duration-[140ms] hover:bg-wash active:scale-[.97] focus:outline-none focus-visible:ring-2 focus-visible:ring-splash/50 pointer-coarse:h-11"
          >
            <CpuChipIcon aria-hidden="true" className="h-4 w-4 shrink-0 text-ink-muted" />
            <span className="min-w-0 flex-1 truncate text-left">
              {showHarnessLabel ? `${harness.label} · ` : null}
              {shown}
            </span>
            <ChevronUpIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-ink-subtle" />
          </button>
        )
      }
    >
      <div className={sheet ? "flex flex-col gap-3 p-2" : "contents"}>
        <div className="px-2 pt-1">
          <p className="text-ui font-semibold text-ink">{harness.label}</p>
          {models.data?.note && !asking ? (
            <p className="text-micro text-ink-subtle">{models.data.note}</p>
          ) : null}
        </div>
        {models.isPending || asking ? (
          <RowsSkeleton label="Loading models" rows={3} />
        ) : models.isError ? (
          <ErrorBlock error={models.error} onRetry={() => void models.refetch()} />
        ) : items.length === 0 ? (
          <p className="px-3 py-2 text-ui text-ink-muted">
            {harness.label} hasn't listed its models yet. It starts on its own default.
          </p>
        ) : (
          <RadixRadioGroup.Root
            aria-label={label}
            value={current ?? ""}
            onValueChange={pickModel}
            className="flex flex-col gap-1"
          >
            {items.map((m) => {
              const selected = m.id === current;
              return (
                <RadixRadioGroup.Item
                  key={m.id}
                  value={m.id}
                  onClick={sheet && selected ? () => setOpen(false) : undefined}
                  className={`flex ${sheet ? "min-h-11" : "min-h-9"} w-full items-center gap-2 rounded-sm px-3 py-1.5 text-left text-ui text-ink hover:bg-wash coarse:min-h-11 ${ring} ${
                    selected ? "font-semibold" : ""
                  }`}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {m.label}
                    {m.resolvesTo ? (
                      <span className="font-normal text-ink-subtle"> · {m.resolvesTo}</span>
                    ) : null}
                  </span>
                  <CheckIcon
                    aria-hidden="true"
                    className={`size-4 shrink-0 text-splash-ink ${selected ? "" : "invisible"}`}
                  />
                </RadixRadioGroup.Item>
              );
            })}
          </RadixRadioGroup.Root>
        )}
        {custom ? (
          <p className="px-3 text-micro text-ink-subtle">
            {custom === 1 ? "1 custom model is" : `${custom} custom models are`} available in Pi, which runs
            TurnPanel's models. {harness.label} uses its own.
          </p>
        ) : null}
        {renderOptions(true)}
      </div>
    </ModelPickerSurface>
  );
}
