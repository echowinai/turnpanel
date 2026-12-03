import { ChevronDownIcon, XMarkIcon } from "@heroicons/react/16/solid";
import { useState } from "react";
import { Button, field } from "../design/button";
import { Check, Select } from "../design/kit";
import type { ProviderModel } from "./provider-kinds";

type ReasoningFormat = ProviderModel["reasoningFormat"];

const REASONING_FORMATS: { value: ReasoningFormat; label: string }[] = [
  { value: "reasoning_effort", label: "reasoning_effort field" },
  { value: "reasoning", label: "reasoning object (OpenRouter)" },
  { value: "think_tags", label: "<think> tags in the answer" },
  { value: "none", label: "No control" },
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

function NumberField({
  label,
  value,
  onChange,
  step,
  placeholder,
}: {
  label: string;
  value: number | undefined;
  onChange: (n: number | undefined) => void;
  step?: string;
  placeholder?: string;
}) {
  return (
    <label className="flex min-w-0 flex-col gap-1 text-micro font-medium text-ink-muted">
      {label}
      <input
        className={field}
        inputMode="decimal"
        type="number"
        min="0"
        step={step ?? "1"}
        value={value ?? ""}
        placeholder={placeholder}
        onChange={(e) => onChange(numberOrUndefined(e.target.value))}
      />
    </label>
  );
}

/** One offered model: its id, and under a disclosure its name, limits, capabilities and price. */
function ModelRow({
  model,
  onChange,
  onRemove,
}: {
  model: ProviderModel;
  onChange: (next: ProviderModel) => void;
  onRemove: () => void;
}) {
  const [open, setOpen] = useState(false);
  const set = (patch: Partial<ProviderModel>) => onChange({ ...model, ...patch });
  const caps = [model.tools && "tools", model.vision && "vision", model.reasoning && "reasoning"].filter(
    Boolean,
  );
  return (
    <li className="flex flex-col gap-3 rounded-sm bg-sheet p-3">
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          aria-label={`Settings for ${model.id}`}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <ChevronDownIcon
            aria-hidden="true"
            className={`size-4 shrink-0 text-ink-subtle transition-transform ${open ? "" : "-rotate-90"}`}
          />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-mono text-micro text-ink">{model.id}</span>
            <span className="block truncate text-micro text-ink-subtle">
              {[
                model.name,
                model.contextLength ? `${Math.round(model.contextLength / 1024)}K context` : undefined,
                caps.length ? caps.join(", ") : "text only",
                model.price
                  ? `$${model.price.inputPerMillion} / $${model.price.outputPerMillion} per M`
                  : undefined,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </span>
        </button>
        <button
          type="button"
          aria-label={`Stop offering ${model.id}`}
          onClick={onRemove}
          className="inline-flex size-8 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink coarse:size-11"
        >
          <XMarkIcon aria-hidden="true" className="size-4" />
        </button>
      </div>
      {open ? (
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1 text-micro font-medium text-ink-muted">
            Display name
            <input
              className={field}
              value={model.name ?? ""}
              placeholder={model.id}
              onChange={(e) => set({ name: e.target.value || undefined })}
            />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <NumberField
              label="Context window (tokens)"
              value={model.contextLength}
              onChange={(contextLength) => set({ contextLength })}
            />
            <NumberField
              label="Max output tokens"
              value={model.maxOutputTokens}
              onChange={(maxOutputTokens) => set({ maxOutputTokens })}
            />
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            <Check label="Uses tools" checked={model.tools} onCheckedChange={(tools) => set({ tools })} />
            <Check label="Sees images" checked={model.vision} onCheckedChange={(vision) => set({ vision })} />
            <Check
              label="Reasons"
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
          {model.reasoning ? (
            <div className="flex flex-col gap-1 text-micro font-medium text-ink-muted">
              <span aria-hidden="true">How it reasons</span>
              <Select
                label="How it reasons"
                value={model.reasoningFormat}
                onValueChange={(reasoningFormat) => set({ reasoningFormat })}
                options={REASONING_FORMATS}
              />
            </div>
          ) : null}
          <div className="grid grid-cols-2 gap-3">
            <NumberField
              label="Input, $ per million tokens"
              step="0.01"
              placeholder="Free or unknown"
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
              placeholder="Free or unknown"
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
}: {
  value: ProviderModel[];
  onChange: (next: ProviderModel[]) => void;
  /** What `providers.discover` found, if it has been asked. */
  discovered: ProviderModel[] | undefined;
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
    (d) => !filter || d.id.toLowerCase().includes(filter.toLowerCase()),
  );
  return (
    <div className="flex flex-col gap-3">
      {discovered ? (
        <fieldset className="flex flex-col gap-2 rounded-sm bg-sheet p-3">
          <legend className="sr-only">Discovered models</legend>
          <div className="flex items-center justify-between gap-2">
            <span className="text-micro font-semibold text-ink-subtle">
              {discovered.length === 0
                ? "The provider listed no models."
                : `${discovered.length} found. Tick the ones to offer.`}
            </span>
          </div>
          {discovered.length > 8 ? (
            <input
              aria-label="Filter discovered models"
              className={field}
              value={filter}
              placeholder="Filter"
              onChange={(e) => setFilter(e.target.value)}
            />
          ) : null}
          <div className="flex max-h-56 flex-col gap-1 overflow-y-auto">
            {shown.map((d) => (
              <Check
                key={d.id}
                label={<span className="font-mono text-micro">{d.id}</span>}
                checked={value.some((m) => m.id === d.id)}
                onCheckedChange={(on) => onChange(on ? [...value, d] : value.filter((m) => m.id !== d.id))}
              />
            ))}
          </div>
        </fieldset>
      ) : null}
      {value.length > 0 ? (
        <ul aria-label="Models offered" className="flex flex-col gap-2">
          {value.map((m) => (
            <ModelRow
              key={m.id}
              model={m}
              onChange={(next) => onChange(value.map((x) => (x.id === m.id ? next : x)))}
              onRemove={() => onChange(value.filter((x) => x.id !== m.id))}
            />
          ))}
        </ul>
      ) : null}
      <div className="flex gap-2">
        <input
          aria-label="Add a model name"
          className={`${field} font-mono`}
          value={draft}
          placeholder="A model's id, as the provider spells it"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
        <Button variant="neutral" disabled={!draft.trim()} onClick={add}>
          Add
        </Button>
      </div>
    </div>
  );
}
