import {
  CheckCircleIcon,
  ExclamationTriangleIcon,
  EyeIcon,
  EyeSlashIcon,
  PlusIcon,
  XMarkIcon,
} from "@heroicons/react/16/solid";
import {
  BoltIcon,
  CpuChipIcon,
  GlobeAltIcon,
  KeyIcon,
  ServerStackIcon,
  SparklesIcon,
  UsersIcon,
} from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import type { Space } from "@turnpanel/api";
import { Dialog } from "radix-ui";
import { type ReactNode, useId, useState } from "react";
import { toolKey, useToolMutation } from "../api/hooks";
import type { ToolInput, ToolOutput } from "../api/tools";
import { Button, field, floatLayer } from "../design/button";
import { Callout, Check, Outcome, Select } from "../design/kit";
import { useShellSpaces } from "../shell/context";
import { ProviderModels } from "./ProviderModels";
import { KINDS, type ProviderInfo, type ProviderKind, type ProviderModel } from "./provider-kinds";

interface HeaderDraft {
  name: string;
  value: string;
  secret: boolean;
  /** A secret header with a saved value, which a blank value keeps. */
  saved: boolean;
}

interface EndpointPreset {
  id: string;
  label: string;
  name: string;
  baseUrl: string;
  hint: string;
}

const ENDPOINT_PRESETS: EndpointPreset[] = [
  { id: "ollama", label: "Ollama", name: "ollama", baseUrl: "http://localhost:11434/v1", hint: "Local" },
  {
    id: "lm-studio",
    label: "LM Studio",
    name: "lm-studio",
    baseUrl: "http://localhost:1234/v1",
    hint: "Local",
  },
  { id: "vllm", label: "vLLM", name: "vllm", baseUrl: "http://localhost:8000/v1", hint: "Self-hosted" },
  {
    id: "llama-cpp",
    label: "llama.cpp",
    name: "llama-cpp",
    baseUrl: "http://localhost:8080/v1",
    hint: "Self-hosted",
  },
  { id: "openai", label: "OpenAI", name: "openai", baseUrl: "https://api.openai.com/v1", hint: "Cloud" },
  { id: "groq", label: "Groq", name: "groq", baseUrl: "https://api.groq.com/openai/v1", hint: "Cloud" },
  {
    id: "together",
    label: "Together",
    name: "together",
    baseUrl: "https://api.together.xyz/v1",
    hint: "Cloud",
  },
];

/** Structured Prism card section inside the provider studio dialog. */
function StudioSection({
  icon: Icon,
  title,
  subtitle,
  action,
  children,
}: {
  icon: typeof ServerStackIcon;
  title: string;
  subtitle?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-4 rounded-lg border border-line bg-[color-mix(in_oklab,var(--color-well)_48%,var(--color-sheet))] p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <span
            aria-hidden="true"
            className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-sm border border-line bg-sheet text-ink-muted"
          >
            <Icon className="size-4" />
          </span>
          <div className="min-w-0">
            <h3 className="text-ui font-semibold text-ink">{title}</h3>
            {subtitle ? <p className="text-micro text-ink-subtle">{subtitle}</p> : null}
          </div>
        </div>
        {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

/** Extra request headers: name, value and whether the value is a secret (kept write-only like the key). */
function Headers({ value, onChange }: { value: HeaderDraft[]; onChange: (next: HeaderDraft[]) => void }) {
  const set = (i: number, patch: Partial<HeaderDraft>) =>
    onChange(value.map((h, j) => (j === i ? { ...h, ...patch } : h)));
  return (
    <div className="flex flex-col gap-2">
      {value.map((h, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2 rounded-sm border border-line bg-sheet p-2">
          <input
            aria-label={`Header ${i + 1} name`}
            className={`${field} min-w-32 flex-1 font-mono`}
            value={h.name}
            placeholder="HTTP-Referer"
            onChange={(e) => set(i, { name: e.target.value })}
          />
          <input
            aria-label={`Header ${i + 1} value`}
            className={`${field} min-w-36 flex-[2]`}
            type={h.secret ? "password" : "text"}
            autoComplete="off"
            value={h.value}
            placeholder={h.secret && h.saved ? "Saved. Leave blank to keep it." : "Value"}
            onChange={(e) => set(i, { value: e.target.value })}
          />
          <div className="flex items-center gap-2 px-1">
            <Check label="Secret" checked={h.secret} onCheckedChange={(secret) => set(i, { secret })} />
            <button
              type="button"
              aria-label={`Remove header ${h.name || i + 1}`}
              onClick={() => onChange(value.filter((_, j) => j !== i))}
              className="inline-flex size-8 items-center justify-center rounded-sm text-ink-subtle transition-colors hover:bg-wash hover:text-error-ink coarse:size-11"
            >
              <XMarkIcon aria-hidden="true" className="size-4" />
            </button>
          </div>
        </div>
      ))}
      <div>
        <Button
          size="sm"
          variant="ghost"
          className="border border-dashed border-line bg-sheet/50 hover:bg-wash"
          onClick={() => onChange([...value, { name: "", value: "", secret: false, saved: false }])}
        >
          <PlusIcon className="size-3.5" aria-hidden="true" />
          <span>Add a header</span>
        </Button>
      </div>
    </div>
  );
}

type TestResult = ToolOutput<"providers.test">;

function TestLine({ label, step }: { label: string; step: TestResult["chat"] }) {
  const Icon = step.ok ? CheckCircleIcon : ExclamationTriangleIcon;
  return (
    <li
      className={`flex items-start gap-2.5 rounded-sm border p-3 ${
        step.ok
          ? "border-[color-mix(in_oklab,var(--color-accent)_32%,transparent)] bg-[color-mix(in_oklab,var(--color-accent)_8%,var(--color-sheet))]"
          : "border-[color-mix(in_oklab,var(--color-error)_34%,transparent)] bg-[color-mix(in_oklab,var(--color-error)_8%,var(--color-sheet))]"
      }`}
    >
      <Icon
        aria-hidden="true"
        className={`mt-0.5 size-4 shrink-0 ${step.ok ? "text-accent-deep" : "text-error-ink"}`}
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-ui font-medium text-ink">
            {label}: {step.ok ? "passed" : "failed"}
          </span>
          <span className="rounded-full border border-line bg-sheet px-2 py-0.5 font-mono text-[11px] text-ink-subtle tabular-nums">
            {Math.round(step.latencyMs)} ms
          </span>
        </div>
        {step.error ? <p className="mt-1 text-micro text-ink-muted">{step.error}</p> : null}
      </div>
    </li>
  );
}

/**
 * Add or change one provider: structured Prism studio dialog with sticky header & footer, quick-start
 * OpenAI-compatible presets, model discovery with capability badges, per-model configuration drawer,
 * live connection test diagnostics, and space access controls.
 */
export function ProviderEditor({
  open,
  onOpenChange,
  provider,
  startKind = "openai_compatible",
  onSaved,
  availableSpaces,
  initialSpaceId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The provider being changed; omit to add one. */
  provider?: ProviderInfo | undefined;
  startKind?: ProviderKind;
  onSaved?: () => void;
  availableSpaces?: Space[];
  initialSpaceId?: string | null;
}) {
  const formId = useId();
  const client = useQueryClient();
  const shell = useShellSpaces();
  const spaces = availableSpaces ?? shell.spaces;
  const editing = provider !== undefined;
  const [kind, setKind] = useState<ProviderKind>(provider?.kind ?? startKind);
  const meta = KINDS.find((k) => k.value === kind);
  const [name, setName] = useState(provider?.name ?? meta?.defaultName ?? "");
  const [label, setLabel] = useState(provider?.label ?? "");
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [clearKey, setClearKey] = useState(false);
  const [headers, setHeaders] = useState<HeaderDraft[]>(
    (provider?.headers ?? []).map((h) => ({
      name: h.name,
      value: h.secret ? "" : (h.value ?? ""),
      secret: h.secret,
      saved: h.secret && h.hasValue,
    })),
  );
  const [models, setModels] = useState<ProviderModel[]>(provider?.models ?? []);
  const [responsesApi, setResponsesApi] = useState(provider?.responsesApi ?? false);
  const [spaceId, setSpaceId] = useState(
    provider?.spaceId ?? spaces.find((s) => s.id === initialSpaceId)?.id ?? "",
  );
  const [allowed, setAllowed] = useState<"all" | string[]>(provider?.allowedSpaces ?? "all");
  const [testModel, setTestModel] = useState("");
  const set = useToolMutation("providers.set", {
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: toolKey("providers.list", null) });
      void client.invalidateQueries({ queryKey: ["tool", "models.list"] });
      setApiKey("");
      onOpenChange(false);
      onSaved?.();
    },
  });
  const discover = useToolMutation("providers.discover");
  const test = useToolMutation("providers.test");
  const custom = kind === "openai_compatible";
  const hasSavedKey = editing && provider.hasKey && !clearKey;

  const headerInput = headers
    .filter((h) => h.name.trim())
    .map((h) => ({ name: h.name.trim(), secret: h.secret, ...(h.value ? { value: h.value } : {}) }));
  // A discovery or test of what is in the form, falling back to the saved key and secret headers.
  const target: Pick<
    ToolInput<"providers.discover">,
    "name" | "spaceId" | "kind" | "baseUrl" | "apiKey" | "headers"
  > = {
    ...(editing ? { name: provider.name } : {}),
    ...(spaceId ? { spaceId } : {}),
    kind,
    ...(custom && baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    headers: headerInput,
  };
  const chosenTest = models.find((m) => m.id === testModel) ?? models[0];
  const canReach = !custom || Boolean(baseUrl);
  const hasPaidModel = models.some(
    (m) => m.price && (m.price.inputPerMillion > 0 || m.price.outputPerMillion > 0),
  );
  const dialogTitle = editing
    ? `Change ${provider.label ?? provider.name}`
    : custom
      ? "Add OpenAI-compatible provider"
      : `Connect ${meta?.label ?? "a provider"}`;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fade-in fixed inset-0 z-40 bg-scrim" />
        <Dialog.Content
          aria-describedby={undefined}
          className={`${floatLayer} pop-in fixed left-1/2 top-[5vh] z-50 flex max-h-[90vh] w-[min(52rem,calc(100vw-2rem))] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-line shadow-[0_28px_72px_-24px_var(--prism-shadow-color)] before:pointer-events-none before:absolute before:inset-x-6 before:top-0 before:z-10 before:h-px before:bg-(--prism-line) before:content-[''] max-sm:bottom-[var(--keyboard-inset,0px)] max-sm:left-0 max-sm:top-auto max-sm:max-h-[calc(100dvh-var(--keyboard-inset,0px)-var(--safe-top)-0.5rem)] max-sm:w-full max-sm:translate-x-0 max-sm:rounded-b-none`}
        >
          {/* Sticky Studio Header */}
          <header className="flex shrink-0 items-start justify-between gap-3 border-b border-line bg-[linear-gradient(180deg,color-mix(in_oklab,var(--color-sheet)_92%,var(--color-sky)_8%),var(--color-sheet))] px-5 py-4 sm:px-6">
            <div className="flex min-w-0 items-start gap-3">
              <span
                aria-hidden="true"
                className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-md border border-[color-mix(in_oklab,var(--color-accent)_32%,transparent)] bg-[color-mix(in_oklab,var(--color-accent)_12%,var(--color-sheet))] text-accent-deep"
              >
                <ServerStackIcon className="size-5" />
              </span>
              <div className="min-w-0">
                <Dialog.Title className="font-display text-h3 font-semibold tracking-[-0.015em] text-ink">
                  {dialogTitle}
                </Dialog.Title>
                <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-micro text-ink-muted">
                  <span>{meta?.label ?? kind}</span>
                  {name ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono text-ink-subtle">{name}/*</span>
                    </>
                  ) : null}
                  {hasSavedKey ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-accent-deep">Key saved</span>
                    </>
                  ) : null}
                </p>
              </div>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close"
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-sm text-ink-muted transition-colors hover:bg-wash hover:text-ink coarse:size-11"
              >
                <XMarkIcon className="size-4" aria-hidden="true" />
              </button>
            </Dialog.Close>
          </header>

          {/* Scrollable Studio Body */}
          <form
            id={formId}
            className="min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-6"
            onSubmit={(e) => {
              e.preventDefault();
              if (!models.length || set.isPending) return;
              set.mutate({
                name,
                ...(label.trim() ? { label: label.trim() } : {}),
                kind,
                ...(custom && baseUrl ? { baseUrl } : {}),
                ...(apiKey ? { apiKey } : {}),
                ...(clearKey && !apiKey ? { clearKey: true } : {}),
                models,
                ...(headerInput.length > 0 || (provider?.headers.length ?? 0) > 0
                  ? { headers: headerInput }
                  : {}),
                ...(responsesApi ? { responsesApi } : {}),
                ...(spaceId ? { spaceId } : allowed !== "all" ? { allowedSpaces: allowed } : {}),
              });
            }}
          >
            <div className="flex flex-col gap-5">
              {/* 1. Provider Type & Connection */}
              <StudioSection
                icon={GlobeAltIcon}
                title="Connection"
                subtitle={
                  custom
                    ? "Connect any server or gateway speaking the OpenAI Chat Completions API."
                    : meta?.blurb
                }
              >
                {/* Provider kind choice tiles (when adding) */}
                {!editing ? (
                  <div className="flex flex-col gap-2">
                    <span className="text-micro font-semibold text-ink-muted">Kind</span>
                    <div
                      role="radiogroup"
                      aria-label="Kind"
                      className="grid grid-cols-2 gap-2 sm:grid-cols-4"
                    >
                      {KINDS.map((k) => {
                        const selected = kind === k.value;
                        return (
                          /* biome-ignore lint/a11y/useSemanticElements: visual choice tile for provider kind */
                          <button
                            key={k.value}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            onClick={() => {
                              setKind(k.value);
                              setName(k.defaultName);
                            }}
                            className={`flex flex-col gap-0.5 rounded-md border px-3 py-2.5 text-left transition-[background-color,border-color,box-shadow] duration-[140ms] focus:outline-none focus-visible:ring-2 focus-visible:ring-sky/40 ${
                              selected
                                ? "border-[color-mix(in_oklab,var(--color-accent)_48%,transparent)] bg-[linear-gradient(135deg,color-mix(in_oklab,var(--color-accent)_12%,var(--color-sheet)),color-mix(in_oklab,var(--color-sky)_6%,var(--color-sheet)))] shadow-[0_0_0_2px_color-mix(in_oklab,var(--color-accent)_10%,transparent)]"
                                : "border-line bg-sheet hover:bg-wash"
                            }`}
                          >
                            <span className="truncate text-ui font-semibold text-ink">
                              {k.value === "openai_compatible" ? "OpenAI-compatible" : k.label}
                            </span>
                            <span className="truncate text-[11px] text-ink-subtle">
                              {k.value === "openai_compatible" ? "Self-hosted or gateway" : "Official API"}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {/* Quick-start presets for common OpenAI-compatible servers */}
                {!editing && custom ? (
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-micro font-semibold text-ink-muted">Quick presets</span>
                      <span className="text-micro text-ink-subtle">Prefills name and endpoint</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {ENDPOINT_PRESETS.map((preset) => {
                        const active = baseUrl === preset.baseUrl;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            onClick={() => {
                              setLabel(preset.label);
                              setName(preset.name);
                              setBaseUrl(preset.baseUrl);
                            }}
                            className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-micro font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-sky/40 ${
                              active
                                ? "border-[color-mix(in_oklab,var(--color-accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--color-accent)_14%,var(--color-sheet))] text-accent-deep"
                                : "border-line bg-sheet text-ink-muted hover:bg-wash hover:text-ink"
                            }`}
                          >
                            <span>{preset.label}</span>
                            <span className="font-mono text-[10px] opacity-70">{preset.hint}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {/* Name + Id */}
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="flex min-w-0 flex-col gap-1.5 text-ui font-medium text-ink-muted">
                    <span>Display name</span>
                    <input
                      className={field}
                      value={label}
                      placeholder={custom ? "Office vLLM" : meta?.label}
                      onChange={(e) => {
                        const next = e.target.value;
                        // A new provider's id follows its display name until someone types one.
                        if (!editing && name === slug(label)) setName(slug(next));
                        setLabel(next);
                      }}
                    />
                    <span className="text-micro font-normal text-ink-subtle">
                      What the model picker groups its models under.
                    </span>
                  </label>
                  <label className="flex min-w-0 flex-col gap-1.5 text-ui font-medium text-ink-muted">
                    <span>Id</span>
                    <input
                      className={`${field} font-mono`}
                      value={name}
                      disabled={editing}
                      placeholder={custom ? "office-vllm" : meta?.defaultName}
                      onChange={(e) => setName(e.target.value)}
                      required
                    />
                    <span className="text-micro font-normal text-ink-subtle">
                      Lowercase letters, digits, - and _. Models are{" "}
                      <span className="font-mono">{name || "id"}/model</span>.
                    </span>
                  </label>
                </div>

                {/* Base URL (OpenAI-compatible only) */}
                {custom ? (
                  <label className="flex min-w-0 flex-col gap-1.5 text-ui font-medium text-ink-muted">
                    <span>Base URL</span>
                    <input
                      className={`${field} font-mono`}
                      type="url"
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      required
                      placeholder="https://gpu-box.example.org/v1"
                    />
                    <span className="text-micro font-normal text-ink-subtle">
                      Ending in <span className="font-mono">/v1</span>. TurnPanel's server makes the calls, so{" "}
                      <span className="font-mono">localhost</span> is the server's own computer.
                    </span>
                  </label>
                ) : null}

                {/* API Key */}
                <div className="flex flex-col gap-2">
                  <label className="flex min-w-0 flex-col gap-1.5 text-ui font-medium text-ink-muted">
                    <span className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5">
                        <KeyIcon className="size-3.5 text-ink-subtle" aria-hidden="true" />
                        <span>{custom ? "API key (optional)" : "API key"}</span>
                      </span>
                      {hasSavedKey ? (
                        <span className="rounded-full border border-[color-mix(in_oklab,var(--color-accent)_32%,transparent)] bg-[color-mix(in_oklab,var(--color-accent)_10%,var(--color-sheet))] px-2 py-0.5 text-[11px] font-medium text-accent-deep">
                          Key saved
                        </span>
                      ) : null}
                    </span>
                    <div className="relative">
                      <input
                        className={`${field} pr-10 font-mono`}
                        type={showKey ? "text" : "password"}
                        autoComplete="off"
                        value={apiKey}
                        placeholder={
                          hasSavedKey
                            ? "Leave blank to keep the saved key"
                            : custom
                              ? "Optional for local servers"
                              : "sk-..."
                        }
                        onChange={(e) => setApiKey(e.target.value)}
                        required={!custom && !(editing && provider.hasKey)}
                      />
                      <button
                        type="button"
                        aria-label={showKey ? "Hide API key" : "Show API key"}
                        onClick={() => setShowKey((s) => !s)}
                        className="absolute right-1.5 top-1/2 inline-flex size-7 -translate-y-1/2 items-center justify-center rounded-xs text-ink-subtle transition-colors hover:bg-wash hover:text-ink"
                      >
                        {showKey ? (
                          <EyeSlashIcon className="size-4" aria-hidden="true" />
                        ) : (
                          <EyeIcon className="size-4" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                    <span className="text-micro font-normal text-ink-subtle">
                      {hasSavedKey
                        ? "A key is saved. Leave this blank to keep it."
                        : custom
                          ? "Leave blank for a server that needs none. Write-only: it can't be shown again."
                          : "Write-only: it can't be shown again."}
                    </span>
                  </label>
                  {custom && editing && provider.hasKey ? (
                    <Check label="Forget the saved key" checked={clearKey} onCheckedChange={setClearKey} />
                  ) : null}
                </div>

                {/* Extra headers + Responses API */}
                <div className="flex flex-col gap-3 border-t border-line/70 pt-3">
                  <fieldset className="flex flex-col gap-2">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <legend className="text-micro font-semibold text-ink-muted">Extra headers</legend>
                      <span className="text-micro text-ink-subtle">
                        Such as OpenRouter's HTTP-Referer, or an organization or project id.
                      </span>
                    </div>
                    <Headers value={headers} onChange={setHeaders} />
                  </fieldset>
                  {custom ? (
                    <Check
                      label="Also serves the Responses API (/v1/responses)"
                      checked={responsesApi}
                      onCheckedChange={setResponsesApi}
                    />
                  ) : null}
                </div>
              </StudioSection>

              {/* 2. Models */}
              <StudioSection
                icon={CpuChipIcon}
                title="Models to offer"
                subtitle="Only these show in the model picker. Discover from your endpoint or add IDs manually."
                action={
                  <Button
                    size="sm"
                    variant="tonal"
                    disabled={!canReach || discover.isPending}
                    onClick={() => discover.mutate(target)}
                  >
                    <SparklesIcon className="size-3.5" aria-hidden="true" />
                    <span>{discover.isPending ? "Asking the provider" : "Discover models"}</span>
                  </Button>
                }
              >
                {discover.error ? (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-sm border border-[color-mix(in_oklab,var(--color-error)_34%,transparent)] bg-[color-mix(in_oklab,var(--color-error)_9%,var(--color-sheet))] px-3 py-2 text-micro text-error-ink"
                  >
                    <ExclamationTriangleIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    <span>{discover.error.message}</span>
                  </div>
                ) : null}
                <ProviderModels
                  value={models}
                  onChange={setModels}
                  discovered={discover.data?.models}
                  providerId={name}
                />
              </StudioSection>

              {/* 3. Live Connection Test */}
              {models.length > 0 ? (
                <StudioSection
                  icon={BoltIcon}
                  title="Test connection"
                  subtitle={`Sends a tiny chat completion${chosenTest?.tools ? ", then a tool call" : ""}. Providers may charge for it.`}
                  action={
                    <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                      {models.length > 1 ? (
                        <Select
                          size="sm"
                          className="!w-auto min-w-36"
                          label="Model to test"
                          value={chosenTest?.id ?? ""}
                          onValueChange={setTestModel}
                          options={models.map((m) => ({ value: m.id, label: m.name ?? m.id }))}
                        />
                      ) : null}
                      <Button
                        size="sm"
                        variant="neutral"
                        className="shrink-0"
                        disabled={!canReach || !chosenTest || test.isPending}
                        onClick={() =>
                          chosenTest &&
                          test.mutate({ ...target, model: chosenTest.id, tools: chosenTest.tools })
                        }
                      >
                        {test.isPending ? "Testing" : "Test connection"}
                      </Button>
                    </div>
                  }
                >
                  {test.data ? (
                    <ul aria-label="Test results" className="flex flex-col gap-2">
                      <TestLine label="Chat" step={test.data.chat} />
                      {test.data.tools ? <TestLine label="Tool call" step={test.data.tools} /> : null}
                    </ul>
                  ) : (
                    <p className="text-micro text-ink-subtle">
                      Ready to test{" "}
                      <span className="font-mono text-ink">
                        {name ? `${name}/` : ""}
                        {chosenTest?.id}
                      </span>{" "}
                      before saving.
                    </p>
                  )}
                  <Outcome error={test.error} />
                </StudioSection>
              ) : null}

              {/* 4. Access & Spaces */}
              <StudioSection
                icon={UsersIcon}
                title="Access"
                subtitle="Choose which spaces can pick models from this provider."
              >
                <div className="flex flex-col gap-3">
                  <div className="flex flex-col gap-1.5 text-ui font-medium text-ink-muted">
                    <span aria-hidden="true">Who can use it</span>
                    <Select
                      label="Who can use it"
                      value={spaceId}
                      disabled={editing}
                      onValueChange={setSpaceId}
                      options={[
                        { value: "", label: "The organization's spaces" },
                        ...spaces.map((s) => ({ value: s.id, label: `Only ${s.name}` })),
                      ]}
                    />
                  </div>
                  {!spaceId ? (
                    <fieldset className="flex flex-col gap-2.5 rounded-sm border border-line bg-sheet p-3">
                      <legend className="sr-only">Spaces that may use it</legend>
                      <span aria-hidden="true" className="text-micro font-semibold text-ink-muted">
                        Spaces that may use it
                      </span>
                      <Check
                        label="All spaces"
                        checked={allowed === "all"}
                        onCheckedChange={(on) => setAllowed(on ? "all" : [])}
                      />
                      {allowed !== "all" ? (
                        <div className="grid gap-1.5 border-t border-line/70 pt-2 sm:grid-cols-2">
                          {spaces.map((s) => (
                            <Check
                              key={s.id}
                              label={s.name}
                              checked={allowed.includes(s.id)}
                              onCheckedChange={(on) =>
                                setAllowed(on ? [...allowed, s.id] : allowed.filter((id) => id !== s.id))
                              }
                            />
                          ))}
                        </div>
                      ) : null}
                    </fieldset>
                  ) : null}
                </div>
              </StudioSection>

              {hasPaidModel ? (
                <Callout>
                  Some of these models cost money per token. They are only used where someone chooses them;
                  TurnPanel never switches a job to one on its own.
                </Callout>
              ) : null}
              <Outcome error={set.error} />
            </div>
          </form>

          {/* Sticky Studio Footer */}
          <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-line bg-[color-mix(in_oklab,var(--color-well)_56%,var(--color-sheet))] px-5 py-3.5 max-sm:pb-[calc(0.875rem+var(--safe-bottom))] sm:px-6">
            <div className="flex min-w-0 items-center gap-2 font-mono text-micro text-ink-subtle">
              <span>
                {models.length === 0
                  ? "Select or add a model to save"
                  : `${models.length} ${models.length === 1 ? "model" : "models"}`}
              </span>
              {custom && baseUrl ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="max-w-[16rem] truncate" title={baseUrl}>
                    {baseUrl}
                  </span>
                </>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button variant="ghost" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button
                type="submit"
                form={formId}
                variant="primary"
                disabled={set.isPending || !models.length}
              >
                {set.isPending ? "Saving" : "Save provider"}
              </Button>
            </div>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** An id from a display name: "Office vLLM" is office-vllm. */
function slug(text: string): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .replace(/-+$/, "")
    .slice(0, 32);
  return s;
}
