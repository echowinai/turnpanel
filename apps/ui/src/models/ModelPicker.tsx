import {
  AdjustmentsHorizontalIcon,
  CheckIcon,
  ChevronUpDownIcon,
  EyeIcon,
  LightBulbIcon,
  WrenchIcon,
} from "@heroicons/react/16/solid";
import { ChevronUpIcon, CloudIcon, CpuChipIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { RadioGroup } from "radix-ui";
import { useId, useState } from "react";
import { useStreamTopic, useTool } from "../api/hooks";
import { COMPOSER_MODEL_CHIP } from "../composer/faces";
import { floatLayer } from "../design/button";
import { formatBytes } from "../design/format";
import { Check, Chip, ErrorBlock, RowsSkeleton } from "../design/kit";
import { availability, hostedReason, type ModelEntry } from "./availability";
import { ModelPickerSurface, useModelPickerSheet } from "./ModelPickerSurface";

const CAPABILITIES = ["vision", "tools", "reasoning"] as const;
const DEFAULT = "__default__";

const ring =
  "focus-visible:outline-none focus-visible:shadow-[0_0_0_1px_var(--color-splash),0_0_0_4px_color-mix(in_oklab,var(--color-splash)_28%,transparent)]";

const TILE_FACE = (selected: boolean): string =>
  `flex h-full min-w-0 flex-col justify-between gap-1 rounded-md border p-3 text-left transition-[background-color,border-color,box-shadow] duration-[140ms] focus:outline-none focus-visible:ring-2 focus-visible:ring-sky/40 disabled:cursor-default disabled:opacity-60 pointer-coarse:min-h-11 ${
    selected
      ? "border-[color-mix(in_oklab,var(--color-accent)_48%,transparent)] bg-[linear-gradient(135deg,color-mix(in_oklab,var(--color-accent)_12%,var(--color-sheet)),color-mix(in_oklab,var(--color-sky)_7%,var(--color-sheet)))] shadow-[0_0_0_3px_color-mix(in_oklab,var(--color-accent)_10%,transparent)]"
      : "border-line bg-well/80 hover:bg-wash"
  }`;

/**
 * The one model picker (models.md §8): one compact control that shows the chosen model and opens the list,
 * Local models with their node and live state, Online models from the person's and space's providers and
 * TurnPanel-hosted ones where allowed. The capability and fit filters sit behind one button, and choosing a
 * local model starts loading it at once. `value` is a model id, or null for the space default.
 */
export function ModelPicker({
  value,
  onChange,
  spaceId,
  label = "Model",
  allowDefault = true,
  requireCapabilities = [],
  className = "",
  presentation = "field",
  defaultLabel = "The space's default",
}: {
  value: string | null;
  onChange: (id: string | null, model?: ModelEntry) => void;
  spaceId?: string;
  label?: string;
  allowDefault?: boolean;
  requireCapabilities?: ("vision" | "tools" | "reasoning")[];
  /** Extra classes for the control, for a ground other than the sheet. */
  className?: string;
  /**
   * `field` is the full-width input; `chip` is the composer's model control (v1's chip in the controls row, an
   * icon square until the composer is 640px wide); `row` is the phone options sheet's full-width row;
   * `tiles` renders inline button-style choice rectangles directly on the page.
   */
  presentation?: "field" | "chip" | "row" | "tiles";
  /** What the control says while no model is chosen. */
  defaultLabel?: string;
}) {
  const groupId = useId();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const inlineTiles = presentation === "tiles";
  const sheet = useModelPickerSheet(inlineTiles ? "row" : presentation);
  const [filtering, setFiltering] = useState(false);
  const [query, setQuery] = useState("");
  const [capabilities, setCapabilities] = useState<string[]>([...requireCapabilities]);
  // A filter can hide the chosen model from the list; its name is kept so the control still says what is chosen.
  const [picked, setPicked] = useState<{ id: string; name: string } | null>(null);
  const input = { ...(spaceId ? { spaceId } : {}), capabilities: capabilities as never[] };
  const models = useTool("models.list", input);

  // Load states and download progress arrive on the `models` topic; the list is the one place they're read.
  useStreamTopic("models", undefined, () => {
    void client.invalidateQueries({ queryKey: ["tool", "models.list", null] });
  });

  const choose = (model: ModelEntry) => {
    onChange(model.id, model);
    setPicked({ id: model.id, name: model.name });
    setOpen(false);
  };

  const items = models.data?.items ?? [];
  const online = items.filter((m) => m.kind !== "local");
  const hosted = online.filter((m) => m.kind === "hosted");
  // Each provider's models under its own name, the way the admin labelled it.
  const byProvider = new Map<string, ModelEntry[]>();
  for (const m of online)
    if (m.kind === "provider") {
      const title = m.providerLabel ?? m.provider ?? "Provider";
      byProvider.set(title, [...(byProvider.get(title) ?? []), m]);
    }
  const chosen = value === null ? undefined : items.find((m) => m.id === value);
  const shown =
    value === null ? defaultLabel : (chosen?.name ?? (picked?.id === value ? picked.name : value));
  const Indicator = chosen && chosen.kind !== "local" ? CloudIcon : CpuChipIcon;
  const filterCount = capabilities.length;

  if (inlineTiles) {
    const q = query.trim().toLowerCase();
    const visibleOnline = q
      ? online.filter((m) =>
          `${m.name} ${m.providerLabel ?? ""} ${m.provider ?? ""}`.toLowerCase().includes(q),
        )
      : online;
    const showSearch = online.length > 9;
    return (
      <div className="@container flex min-w-0 flex-col gap-2.5">
        {showSearch ? (
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter models..."
            aria-label="Filter models"
            className="h-9 w-full max-w-xs rounded-sm border border-line bg-well px-3 text-ui text-ink placeholder:text-ink-subtle focus:bg-sheet focus:outline-none focus-visible:ring-2 focus-visible:ring-sky/40"
          />
        ) : null}
        {models.isPending ? (
          <RowsSkeleton label="Loading models" rows={2} />
        ) : models.isError ? (
          <ErrorBlock error={models.error} onRetry={() => void models.refetch()} />
        ) : (
          <RadioGroup.Root
            aria-label={label}
            aria-describedby={`${groupId}-note`}
            value={value ?? DEFAULT}
            onValueChange={(id) => {
              if (id === DEFAULT) {
                onChange(null);
                return;
              }
              const model = items.find((m) => m.id === id);
              if (model) choose(model);
            }}
            className="grid auto-rows-fr grid-cols-1 gap-2 @[24rem]:grid-cols-2 @[38rem]:grid-cols-3"
          >
            {allowDefault && !q ? (
              <RadioGroup.Item value={DEFAULT} className={TILE_FACE(value === null)}>
                <span className="flex w-full items-center gap-2 text-ui font-semibold text-ink">
                  <span className="min-w-0 flex-1 truncate">The space's default</span>
                  {value === null ? (
                    <CheckIcon aria-hidden="true" className="size-4 shrink-0 text-accent-deep" />
                  ) : null}
                </span>
                <span className="block truncate text-micro text-ink-subtle">Configured default</span>
              </RadioGroup.Item>
            ) : null}
            {visibleOnline.map((m) => {
              const a = availability(m);
              const selected = value === m.id;
              const sub =
                m.kind === "provider"
                  ? (m.providerLabel ?? m.provider ?? "Custom")
                  : (m.provider ?? "TurnPanel-hosted");
              return (
                <RadioGroup.Item
                  key={m.id}
                  value={m.id}
                  disabled={!a.selectable}
                  className={TILE_FACE(selected)}
                >
                  <span className="flex w-full items-center gap-1.5 text-ui font-semibold text-ink">
                    <span className="min-w-0 flex-1 truncate">{m.name}</span>
                    {selected ? (
                      <CheckIcon aria-hidden="true" className="size-4 shrink-0 text-accent-deep" />
                    ) : null}
                  </span>
                  <span className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-micro text-ink-subtle">{sub}</span>
                    <Capabilities model={m} />
                  </span>
                  {a.why ? <span className="block text-micro text-ink-muted">{a.why}</span> : null}
                </RadioGroup.Item>
              );
            })}
          </RadioGroup.Root>
        )}
        {online.length === 0 && !models.isPending && !models.isError ? (
          <p className="text-micro text-ink-muted">
            No online or custom providers yet. An organization admin can add one in Models.
          </p>
        ) : null}
        <p id={`${groupId}-note`} className="sr-only">
          Choose a provider model for this job.
        </p>
        {models.isSuccess && !models.data.hostedModels.available ? (
          <p className="text-micro text-ink-subtle">{hostedReason(models.data.hostedModels.reason)}</p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ModelPickerSurface
        open={open}
        onOpenChange={setOpen}
        sheet={sheet}
        label={label}
        side={presentation === "field" ? "bottom" : "top"}
        popoverClassName={`${floatLayer} pop-in z-[60] flex max-h-[min(30rem,var(--radix-popover-content-available-height))] w-[min(26rem,calc(100vw-1rem))] flex-col rounded-md`}
        trigger={
          presentation === "chip" ? (
            <button
              type="button"
              aria-label={`${label}: ${shown}`}
              title={`Choose model: ${shown}`}
              className={`${COMPOSER_MODEL_CHIP} ${open ? "!bg-wash !text-ink" : ""}`}
            >
              <Indicator aria-hidden="true" className="h-4 w-4 shrink-0" />
              <span className="hidden truncate @min-[640px]/composer:inline">{shown}</span>
              <ChevronUpIcon
                aria-hidden="true"
                className="hidden h-3.5 w-3.5 shrink-0 text-ink-subtle @min-[640px]/composer:block"
              />
            </button>
          ) : presentation === "row" ? (
            <button
              type="button"
              aria-label={`${label}: ${shown}`}
              className="flex h-10 w-full min-w-0 items-center gap-2 rounded-sm bg-well px-3 text-ui text-ink transition-[background-color,transform] duration-[140ms] hover:bg-wash active:scale-[.97] focus:outline-none focus-visible:ring-2 focus-visible:ring-splash/50 pointer-coarse:h-11"
            >
              <Indicator aria-hidden="true" className="h-4 w-4 shrink-0 text-ink-muted" />
              <span className="min-w-0 flex-1 truncate text-left">{shown}</span>
              <ChevronUpIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-ink-subtle" />
            </button>
          ) : (
            <button
              type="button"
              aria-label={`${label}: ${shown}`}
              className={`inline-flex h-10 w-full items-center justify-between gap-2 rounded-sm bg-well px-3 text-left text-ui text-ink transition-[background-color,box-shadow] duration-[240ms] ease-out hover:bg-wash data-[state=open]:bg-sheet data-[state=open]:shadow-[0_0_0_1px_var(--color-splash)] ${ring} ${className}`}
            >
              <span className="min-w-0 flex-1 truncate">{shown}</span>
              <ChevronUpDownIcon aria-hidden="true" className="size-4 shrink-0 text-ink-subtle" />
            </button>
          )
        }
      >
        <div className="flex shrink-0 items-center justify-between gap-2 px-4 pt-3 pb-1">
          {sheet ? null : <span className="text-ui font-semibold text-ink-subtle">{label}</span>}
          <button
            type="button"
            aria-expanded={filtering}
            onClick={() => setFiltering((v) => !v)}
            className={`inline-flex ${sheet ? "h-11" : "h-8"} items-center gap-1.5 rounded-sm px-2 text-ui text-ink-muted hover:bg-wash hover:text-ink coarse:h-11 ${ring}`}
          >
            <AdjustmentsHorizontalIcon aria-hidden="true" className="size-4" />
            Filters
            {filterCount > 0 ? (
              <span className="font-mono text-micro text-splash-ink">{filterCount}</span>
            ) : null}
          </button>
        </div>
        {filtering ? (
          <div className="flex shrink-0 flex-wrap gap-x-4 gap-y-2 px-4 py-2">
            {CAPABILITIES.map((c) => (
              <Check
                key={c}
                label={c === "tools" ? "Uses tools" : c === "vision" ? "Sees images" : "Reasons"}
                checked={capabilities.includes(c)}
                onCheckedChange={(on) =>
                  setCapabilities((prev) => (on ? [...prev, c] : prev.filter((x) => x !== c)))
                }
              />
            ))}
          </div>
        ) : null}
        <div className={sheet ? "p-2" : "min-h-0 flex-1 overflow-y-auto p-2"}>
          {models.isPending ? (
            <RowsSkeleton label="Loading models" rows={3} />
          ) : models.isError ? (
            <ErrorBlock error={models.error} onRetry={() => void models.refetch()} />
          ) : (
            <RadioGroup.Root
              aria-label={label}
              aria-describedby={`${groupId}-note`}
              value={value ?? DEFAULT}
              onValueChange={(id) => {
                if (id === DEFAULT) {
                  onChange(null);
                  setOpen(false);
                  return;
                }
                const model = items.find((m) => m.id === id);
                if (model) choose(model);
              }}
              className="flex flex-col gap-3"
            >
              {allowDefault ? (
                <div className="flex flex-col">
                  <Row value={DEFAULT} selected={value === null} selectable>
                    <span className="min-w-0 flex-1 truncate text-ui text-ink">The space's default</span>
                  </Row>
                </div>
              ) : null}
              {[...byProvider].map(([title, models]) => (
                <ModelGroup key={title} title={title} models={models} value={value} empty="" />
              ))}
              {hosted.length > 0 ? (
                <ModelGroup title="TurnPanel-hosted" models={hosted} value={value} empty="" />
              ) : null}
              {online.length === 0 ? (
                <ModelGroup
                  title="Online"
                  models={[]}
                  value={value}
                  empty="No online or custom providers yet. An organization admin can add one in Models."
                />
              ) : null}
            </RadioGroup.Root>
          )}
          <p id={`${groupId}-note`} className="sr-only">
            Choose a provider model for this job.
          </p>
          {models.isSuccess && !models.data.hostedModels.available ? (
            <p className="px-3 pt-3 text-micro text-ink-subtle">
              {hostedReason(models.data.hostedModels.reason)}
            </p>
          ) : null}
        </div>
      </ModelPickerSurface>
    </div>
  );
}

function Row({
  value,
  selected,
  selectable,
  children,
}: {
  value: string;
  selected: boolean;
  selectable: boolean;
  children: React.ReactNode;
}) {
  return (
    <RadioGroup.Item
      value={value}
      disabled={!selectable}
      className={`flex min-h-11 w-full items-center gap-3 rounded-sm px-3 py-1.5 text-left hover:bg-wash disabled:opacity-70 disabled:hover:bg-transparent coarse:min-h-14 ${ring} ${
        selected ? "bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))]" : ""
      }`}
    >
      {children}
      <CheckIcon
        aria-hidden="true"
        className={`size-4 shrink-0 text-splash-ink ${selected ? "" : "invisible"}`}
      />
    </RadioGroup.Item>
  );
}

function ModelGroup({
  title,
  models,
  value,
  empty,
}: {
  title: string;
  models: ModelEntry[];
  value: string | null;
  empty: string;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset can't sit inside the radio group that owns these items
    <div role="group" aria-label={title} className="flex flex-col">
      <span aria-hidden="true" className="px-3 pb-1 text-micro font-semibold text-ink-subtle">
        {title}
      </span>
      {models.length === 0 ? <p className="px-3 pb-1 text-ui text-ink-muted">{empty}</p> : null}
      {models.map((m) => {
        const a = availability(m);
        return (
          <Row key={m.id} value={m.id} selected={value === m.id} selectable={a.selectable}>
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-ui text-ink">{m.name}</span>
                <Capabilities model={m} />
              </span>
              <span className="block truncate font-mono text-micro text-ink-subtle">
                {[
                  m.kind === "local" ? m.nodeName : m.kind === "provider" ? undefined : m.provider,
                  m.contextLength && m.kind !== "local"
                    ? `${Math.round(m.contextLength / 1024)}K context`
                    : undefined,
                  m.price
                    ? `$${m.price.inputPerMillion} in / $${m.price.outputPerMillion} out per M tokens`
                    : undefined,
                  m.quantisation,
                  m.bytes ? formatBytes(m.bytes) : undefined,
                  m.tokensPerSecond ? `${Math.round(m.tokensPerSecond)} tokens/s` : undefined,
                  m.fit && m.state !== "loaded" && !a.why ? m.fit.message : undefined,
                ]
                  .filter(Boolean)
                  .join(", ")}
              </span>
              {a.why ? <span className="block text-micro text-ink-muted">{a.why}</span> : null}
            </span>
            {m.kind === "provider" ? <Chip tone="splash">Custom</Chip> : <Chip tone={a.tone}>{a.word}</Chip>}
          </Row>
        );
      })}
    </div>
  );
}

const CAPABILITY_ICONS = [
  { key: "tools", Icon: WrenchIcon, label: "Uses tools" },
  { key: "vision", Icon: EyeIcon, label: "Sees images" },
  { key: "reasoning", Icon: LightBulbIcon, label: "Reasons" },
] as const;

/** Small icons for what a model can do, each with its words for screen readers and on hover. */
function Capabilities({ model }: { model: ModelEntry }) {
  const has = CAPABILITY_ICONS.filter((c) => model.capabilities[c.key]);
  if (has.length === 0) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-ink-subtle">
      {has.map(({ key, Icon, label }) => (
        <span key={key} title={label} className="inline-flex">
          <Icon aria-hidden="true" className="size-3.5" />
          <span className="sr-only">{label}</span>
        </span>
      ))}
    </span>
  );
}
