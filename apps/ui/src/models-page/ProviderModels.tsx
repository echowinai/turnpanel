import {
  CheckIcon,
  ChevronDownIcon,
  CpuChipIcon,
  CurrencyDollarIcon,
  EyeIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  SparklesIcon,
  WrenchScrewdriverIcon,
  XMarkIcon,
} from "@heroicons/react/16/solid";
import { useState } from "react";
import { Button, field } from "../design/button";
import { Check } from "../design/kit";
import type { ProviderModel } from "./provider-kinds";

type ReasoningFormat = ProviderModel["reasoningFormat"];

const REASONING_FORMATS: { value: ReasoningFormat; label: string; hint: string }[] = [
  { value: "reasoning_effort", label: "reasoning_effort field", hint: "OpenAI, vLLM, o-series" },
  { value: "reasoning", label: "reasoning object (OpenRouter)", hint: "OpenRouter gateways" },
  { value: "think_tags", label: "<think> tags in the answer", hint: "DeepSeek, Qwen, local GGUF" },
  { value: "none", label: "No control", hint: "Model reasons on its own" },
];

/** A model added by its id alone, with the defaults the server would give it. */
export function modelWithDefaults(id: string): ProviderModel {
  return {
    id,
    tools: true,
    vision: false,
    reasoning: false,
    reasoningFormat: "none",
    streaming: true,
    systemRole: true,
  };
}

const numberOrUndefined = (text: string): number | undefined => {
  const n = Number(text);
  return text.trim() && Number.isFinite(n) && n > 0 ? n : undefined;
};

const formatContext = (tokens: number | undefined): string | null => {
  if (!tokens) return null;
  if (tokens >= 1024 * 1024)
    return `${(tokens / (1024 * 1024)).toFixed(tokens % (1024 * 1024) === 0 ? 0 : 1)}M ctx`;
  return `${Math.round(tokens / 1024)}K context`;
};

const formatPrice = (price: ProviderModel["price"]): string | null => {
  if (!price) return null;
  if (price.inputPerMillion <= 0 && price.outputPerMillion <= 0) return null;
  return `$${price.inputPerMillion} / $${price.outputPerMillion} per M`;
};

function NumberField({
  label,
  value,
  onChange,
  step,
  placeholder,
  prefix,
  suffix,
}: {
  label: string;
  value: number | undefined;
  onChange: (n: number | undefined) => void;
  step?: string;
  placeholder?: string;
  prefix?: string;
  suffix?: string;
}) {
  return (
    <label className="flex min-w-0 flex-col gap-1.5 text-micro font-medium text-ink-muted">
      <span>{label}</span>
      <div className="relative flex items-center">
        {prefix ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute left-3 font-mono text-micro text-ink-subtle"
          >
            {prefix}
          </span>
        ) : null}
        <input
          className={`${field} font-mono tabular-nums ${prefix ? "pl-7" : ""} ${suffix ? "pr-14" : ""}`}
          inputMode="decimal"
          type="number"
          min="0"
          step={step ?? "1"}
          value={value ?? ""}
          placeholder={placeholder}
          onChange={(e) => onChange(numberOrUndefined(e.target.value))}
        />
        {suffix ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute right-3 font-mono text-micro text-ink-subtle"
          >
            {suffix}
          </span>
        ) : null}
      </div>
    </label>
  );
}

/** Compact visual badge summarizing one model attribute. */
function MetaPill({
  children,
  tone = "neutral",
}: {
  children: React.ReactNode;
  tone?: "neutral" | "accent" | "sky" | "indigo" | "highlight";
}) {
  const tones = {
    neutral: "border-line bg-sheet text-ink-subtle",
    accent:
      "border-[color-mix(in_oklab,var(--color-accent)_30%,transparent)] bg-[color-mix(in_oklab,var(--color-accent)_10%,var(--color-sheet))] text-accent-deep",
    sky: "border-[color-mix(in_oklab,var(--color-sky)_30%,transparent)] bg-[color-mix(in_oklab,var(--color-sky)_10%,var(--color-sheet))] text-rail-active",
    indigo:
      "border-[color-mix(in_oklab,var(--color-indigo)_30%,transparent)] bg-[color-mix(in_oklab,var(--color-indigo)_10%,var(--color-sheet))] text-indigo",
    highlight:
      "border-[color-mix(in_oklab,var(--color-highlight)_34%,transparent)] bg-[color-mix(in_oklab,var(--color-highlight)_12%,var(--color-sheet))] text-highlight",
  } as const;
  return (
    <span
      className={`inline-flex h-5 items-center gap-1 rounded-full border px-2 font-mono text-[11px] font-medium ${tones[tone]}`}
    >
      {children}
    </span>
  );
}

/** Capability toggle card built on a native checkbox so keyboard, screen reader, and click targets all stay crisp. */
function CapabilityToggle({
  label,
  hint,
  checked,
  onCheckedChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <label
      className={`flex cursor-pointer items-start gap-2.5 rounded-sm border p-2.5 transition-[background-color,border-color] duration-[140ms] ${
        checked
          ? "border-[color-mix(in_oklab,var(--color-accent)_40%,transparent)] bg-[color-mix(in_oklab,var(--color-accent)_8%,var(--color-sheet))]"
          : "border-line bg-well/60 hover:bg-wash"
      }`}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onCheckedChange(e.target.checked)}
        className="mt-0.5 size-4 shrink-0 cursor-pointer accent-accent"
      />
      <span className="min-w-0 flex-1">
        <span className="block text-ui font-medium text-ink">{label}</span>
        <span className="block text-micro text-ink-subtle">{hint}</span>
      </span>
    </label>
  );
}

/** One offered model card: crisp summary header with capability pills and an expandable structured settings drawer. */
function ModelRow({
  model,
  providerId,
  onChange,
  onRemove,
}: {
  model: ProviderModel;
  providerId?: string | undefined;
  onChange: (next: ProviderModel) => void;
  onRemove: () => void;
}) {
  const [open, setOpen] = useState(false);
  const set = (patch: Partial<ProviderModel>) => onChange({ ...model, ...patch });
  const ctxLabel = formatContext(model.contextLength);
  const priceLabel = formatPrice(model.price);
  const fullId = providerId ? `${providerId}/${model.id}` : model.id;

  return (
    <li
      className={`overflow-hidden rounded-md border transition-[border-color,box-shadow] duration-[140ms] ${
        open
          ? "border-[color-mix(in_oklab,var(--color-sky)_40%,var(--color-line))] bg-sheet shadow-[0_6px_20px_-14px_var(--prism-shadow-color)]"
          : "border-line bg-sheet hover:border-[color-mix(in_oklab,var(--color-sky)_26%,var(--color-line))]"
      }`}
    >
      <div className="flex items-center gap-2 p-3">
        <button
          type="button"
          aria-expanded={open}
          aria-label={`Settings for ${model.id}`}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-start gap-2.5 rounded-sm text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-sky/40"
        >
          <span
            aria-hidden="true"
            className={`mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-sm border ${
              open
                ? "border-[color-mix(in_oklab,var(--color-sky)_35%,transparent)] bg-[color-mix(in_oklab,var(--color-sky)_12%,var(--color-sheet))] text-rail-active"
                : "border-line bg-well text-ink-muted"
            }`}
          >
            <CpuChipIcon className="size-3.5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="truncate text-ui font-semibold text-ink">{model.name || model.id}</span>
              <span className="truncate font-mono text-micro text-ink-subtle" title={fullId}>
                {model.name ? fullId : providerId ? fullId : null}
              </span>
            </span>
            <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
              {ctxLabel ? <MetaPill>{ctxLabel}</MetaPill> : null}
              {model.tools ? (
                <MetaPill tone="accent">
                  <WrenchScrewdriverIcon className="size-2.5" aria-hidden="true" />
                  Tools
                </MetaPill>
              ) : null}
              {model.vision ? (
                <MetaPill tone="sky">
                  <EyeIcon className="size-2.5" aria-hidden="true" />
                  Vision
                </MetaPill>
              ) : null}
              {model.reasoning ? (
                <MetaPill tone="indigo">
                  <SparklesIcon className="size-2.5" aria-hidden="true" />
                  Reasoning
                </MetaPill>
              ) : null}
              {!model.tools && !model.vision && !model.reasoning ? <MetaPill>Text only</MetaPill> : null}
              {priceLabel ? (
                <MetaPill tone="highlight">
                  <CurrencyDollarIcon className="size-2.5" aria-hidden="true" />
                  {priceLabel}
                </MetaPill>
              ) : null}
            </span>
          </span>
          <span
            aria-hidden="true"
            className="mt-1 inline-flex shrink-0 items-center gap-1 rounded-sm px-2 py-1 text-micro font-medium text-ink-muted"
          >
            <span className="hidden sm:inline">{open ? "Done" : "Configure"}</span>
            <ChevronDownIcon className={`size-4 transition-transform ${open ? "rotate-180" : ""}`} />
          </span>
        </button>
        <button
          type="button"
          aria-label={`Stop offering ${model.id}`}
          title={`Remove ${model.id}`}
          onClick={onRemove}
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-sm text-ink-subtle transition-colors hover:bg-wash hover:text-error-ink coarse:size-11"
        >
          <XMarkIcon aria-hidden="true" className="size-4" />
        </button>
      </div>

      {open ? (
        <div className="flex flex-col gap-4 border-t border-line bg-[color-mix(in_oklab,var(--color-well)_48%,var(--color-sheet))] p-4">
          {/* Identity & Token limits */}
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="flex min-w-0 flex-col gap-1.5 text-micro font-medium text-ink-muted">
              <span>Display name</span>
              <input
                className={field}
                value={model.name ?? ""}
                placeholder={model.id}
                onChange={(e) => set({ name: e.target.value || undefined })}
              />
            </label>
            <NumberField
              label="Context window (tokens)"
              value={model.contextLength}
              placeholder="e.g. 131072"
              onChange={(contextLength) => set({ contextLength })}
            />
            <NumberField
              label="Max output tokens"
              value={model.maxOutputTokens}
              placeholder="e.g. 8192"
              onChange={(maxOutputTokens) => set({ maxOutputTokens })}
            />
          </div>

          {/* Capabilities */}
          <div className="flex flex-col gap-2">
            <span className="text-micro font-semibold text-ink-muted">Capabilities</span>
            <div className="grid gap-2 sm:grid-cols-3">
              <CapabilityToggle
                label="Uses tools"
                hint="Calls functions and files"
                checked={model.tools}
                onCheckedChange={(tools) => set({ tools })}
              />
              <CapabilityToggle
                label="Sees images"
                hint="Accepts screenshots & files"
                checked={model.vision}
                onCheckedChange={(vision) => set({ vision })}
              />
              <CapabilityToggle
                label="Reasons"
                hint="Extended thinking tokens"
                checked={model.reasoning}
                onCheckedChange={(reasoning) =>
                  set({
                    reasoning,
                    reasoningFormat:
                      reasoning && model.reasoningFormat === "none"
                        ? "reasoning_effort"
                        : model.reasoningFormat,
                  })
                }
              />
            </div>
          </div>

          {/* Reasoning protocol selector when reasoning is enabled */}
          {model.reasoning ? (
            <div className="flex flex-col gap-2">
              <span className="text-micro font-semibold text-ink-muted">How it reasons</span>
              <div role="radiogroup" aria-label="How it reasons" className="grid gap-2 sm:grid-cols-2">
                {REASONING_FORMATS.map((fmt) => {
                  const selected = model.reasoningFormat === fmt.value;
                  return (
                    /* biome-ignore lint/a11y/useSemanticElements: visual choice card representing a radio option */
                    <button
                      key={fmt.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => set({ reasoningFormat: fmt.value })}
                      className={`flex items-start justify-between gap-2 rounded-sm border p-2.5 text-left transition-[background-color,border-color] duration-[140ms] focus:outline-none focus-visible:ring-2 focus-visible:ring-sky/40 ${
                        selected
                          ? "border-[color-mix(in_oklab,var(--color-indigo)_46%,transparent)] bg-[color-mix(in_oklab,var(--color-indigo)_10%,var(--color-sheet))]"
                          : "border-line bg-sheet hover:bg-wash"
                      }`}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block text-ui font-medium text-ink">{fmt.label}</span>
                        <span className="block text-micro text-ink-subtle">{fmt.hint}</span>
                      </span>
                      {selected ? (
                        <CheckIcon className="mt-0.5 size-4 shrink-0 text-indigo" aria-hidden="true" />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* Protocol & Pricing */}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-2">
              <span className="text-micro font-semibold text-ink-muted">API behavior</span>
              <div className="flex flex-col gap-2 rounded-sm border border-line bg-sheet p-3">
                <Check
                  label="Streams"
                  checked={model.streaming}
                  onCheckedChange={(streaming) => set({ streaming })}
                />
                <Check
                  label="Takes a system message"
                  checked={model.systemRole}
                  onCheckedChange={(systemRole) => set({ systemRole })}
                />
              </div>
            </div>
            <div className="flex flex-col gap-2">
              <span className="text-micro font-semibold text-ink-muted">Usage cost estimate</span>
              <div className="grid grid-cols-2 gap-2">
                <NumberField
                  label="Input, $ per million tokens"
                  step="0.01"
                  prefix="$"
                  placeholder="0.00"
                  value={model.price?.inputPerMillion}
                  onChange={(n) =>
                    set({
                      price:
                        n === undefined && !model.price?.outputPerMillion
                          ? undefined
                          : { inputPerMillion: n ?? 0, outputPerMillion: model.price?.outputPerMillion ?? 0 },
                    })
                  }
                />
                <NumberField
                  label="Output, $ per million tokens"
                  step="0.01"
                  prefix="$"
                  placeholder="0.00"
                  value={model.price?.outputPerMillion}
                  onChange={(n) =>
                    set({
                      price:
                        n === undefined && !model.price?.inputPerMillion
                          ? undefined
                          : { inputPerMillion: model.price?.inputPerMillion ?? 0, outputPerMillion: n ?? 0 },
                    })
                  }
                />
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </li>
  );
}

/**
 * The models a provider offers: discovered ones to tick, ones added by id, and each one's settings. Discovered
 * settings (context, output limit, capabilities, price) fill in a model when it is ticked.
 */
export function ProviderModels({
  value,
  onChange,
  discovered,
  providerId,
}: {
  value: ProviderModel[];
  onChange: (next: ProviderModel[]) => void;
  /** What `providers.discover` found, if it has been asked. */
  discovered: ProviderModel[] | undefined;
  /** Provider slug prefix used to preview full model IDs (e.g. `office-vllm/qwen3-32b`). */
  providerId?: string | undefined;
}) {
  const [draft, setDraft] = useState("");
  const [filter, setFilter] = useState("");
  const add = () => {
    const ids = draft
      .split(/[\n,]+/)
      .map((n) => n.trim())
      .filter((n) => n && !value.some((m) => m.id === n));
    if (ids.length)
      onChange([...value, ...ids.map((id) => discovered?.find((d) => d.id === id) ?? modelWithDefaults(id))]);
    setDraft("");
  };
  const shown = (discovered ?? []).filter(
    (d) =>
      !filter ||
      d.id.toLowerCase().includes(filter.toLowerCase()) ||
      (d.name?.toLowerCase().includes(filter.toLowerCase()) ?? false),
  );
  const selectedIds = new Set(value.map((m) => m.id));

  return (
    <div className="flex flex-col gap-3">
      {/* Discovered models catalogue */}
      {discovered ? (
        <fieldset className="flex flex-col gap-2.5 rounded-md border border-line bg-sheet p-3">
          <legend className="sr-only">Discovered models</legend>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-micro font-semibold text-ink">
              {discovered.length === 0
                ? "The provider listed no models."
                : `${discovered.length} found. Tick the ones to offer.`}
            </span>
            {discovered.length > 0 ? (
              <span className="font-mono text-micro text-ink-subtle">
                {discovered.filter((d) => selectedIds.has(d.id)).length} selected
              </span>
            ) : null}
          </div>
          {discovered.length > 6 ? (
            <div className="relative">
              <MagnifyingGlassIcon
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-subtle"
              />
              <input
                aria-label="Filter discovered models"
                className={`${field} pl-9`}
                value={filter}
                placeholder="Filter discovered models..."
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
          ) : null}
          {shown.length > 0 ? (
            <div className="flex max-h-56 flex-col gap-1 overflow-y-auto pr-1">
              {shown.map((d) => {
                const picked = selectedIds.has(d.id);
                const ctx = formatContext(d.contextLength);
                const price = formatPrice(d.price);
                return (
                  <div
                    key={d.id}
                    className={`flex flex-wrap items-center justify-between gap-2 rounded-sm border px-2.5 py-2 transition-colors ${
                      picked
                        ? "border-[color-mix(in_oklab,var(--color-accent)_38%,transparent)] bg-[color-mix(in_oklab,var(--color-accent)_8%,var(--color-sheet))]"
                        : "border-transparent bg-well/55 hover:bg-wash"
                    }`}
                  >
                    {/* Keep the Radix form proxy out of the visible checkbox hit area. */}
                    <Check
                      className="relative min-w-0 [&>button]:relative [&>button]:z-10 [&>input]:pointer-events-none"
                      label={
                        <span className="cursor-pointer font-mono text-micro text-ink [overflow-wrap:anywhere]">
                          {d.id}
                        </span>
                      }
                      checked={picked}
                      onCheckedChange={(on) =>
                        onChange(on ? [...value, d] : value.filter((m) => m.id !== d.id))
                      }
                    />
                    <div className="flex flex-wrap items-center gap-1">
                      {ctx ? <MetaPill>{ctx}</MetaPill> : null}
                      {d.tools ? <MetaPill tone="accent">Tools</MetaPill> : null}
                      {d.vision ? <MetaPill tone="sky">Vision</MetaPill> : null}
                      {d.reasoning ? <MetaPill tone="indigo">Reasoning</MetaPill> : null}
                      {price ? <MetaPill tone="highlight">{price}</MetaPill> : null}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : discovered.length > 0 ? (
            <p className="py-2 text-center text-micro text-ink-subtle">No models match "{filter}".</p>
          ) : null}
        </fieldset>
      ) : null}

      {/* Offered models list */}
      {value.length > 0 ? (
        <ul aria-label="Models offered" className="flex flex-col gap-2">
          {value.map((m) => (
            <ModelRow
              key={m.id}
              model={m}
              providerId={providerId}
              onChange={(next) => onChange(value.map((x) => (x.id === m.id ? next : x)))}
              onRemove={() => onChange(value.filter((x) => x.id !== m.id))}
            />
          ))}
        </ul>
      ) : (
        <div className="flex flex-col items-center justify-center gap-1 rounded-md border border-dashed border-line bg-sheet/60 px-4 py-5 text-center">
          <CpuChipIcon className="size-5 text-ink-subtle" aria-hidden="true" />
          <p className="text-ui font-medium text-ink">No models added yet</p>
          <p className="max-w-[38ch] text-micro text-ink-subtle">
            Use Discover models above to pull what your server hosts, or add a model ID directly below.
          </p>
        </div>
      )}

      {/* Manual add bar */}
      <div className="flex gap-2">
        <input
          aria-label="Add a model name"
          className={`${field} font-mono`}
          value={draft}
          placeholder="Add model ID (e.g. qwen3-32b or comma-separated list)"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
        <Button variant="neutral" className="shrink-0" disabled={!draft.trim()} onClick={add}>
          <PlusIcon className="size-4" aria-hidden="true" />
          <span>Add</span>
        </Button>
      </div>
    </div>
  );
}
