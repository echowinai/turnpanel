import { CheckCircleIcon, ExclamationTriangleIcon, XMarkIcon } from "@heroicons/react/16/solid";
import { useQueryClient } from "@tanstack/react-query";
import type { Space } from "@turnpanel/api";
import { type ReactNode, useState } from "react";
import { toolKey, useToolMutation } from "../api/hooks";
import type { ToolInput, ToolOutput } from "../api/tools";
import { Button, field } from "../design/button";
import { Callout, Check, FormDialog, Labeled, Outcome, Select } from "../design/kit";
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

/** Extra request headers: name, value and whether the value is a secret (kept write-only like the key). */
function Headers({ value, onChange }: { value: HeaderDraft[]; onChange: (next: HeaderDraft[]) => void }) {
  const set = (i: number, patch: Partial<HeaderDraft>) =>
    onChange(value.map((h, j) => (j === i ? { ...h, ...patch } : h)));
  return (
    <div className="flex flex-col gap-2">
      {value.map((h, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          <input
            aria-label={`Header ${i + 1} name`}
            className={`${field} min-w-32 flex-1 font-mono`}
            value={h.name}
            placeholder="HTTP-Referer"
            onChange={(e) => set(i, { name: e.target.value })}
          />
          <input
            aria-label={`Header ${i + 1} value`}
            className={`${field} min-w-32 flex-[2]`}
            type={h.secret ? "password" : "text"}
            autoComplete="off"
            value={h.value}
            placeholder={h.secret && h.saved ? "Saved. Leave blank to keep it." : "Value"}
            onChange={(e) => set(i, { value: e.target.value })}
          />
          <Check label="Secret" checked={h.secret} onCheckedChange={(secret) => set(i, { secret })} />
          <button
            type="button"
            aria-label={`Remove header ${h.name || i + 1}`}
            onClick={() => onChange(value.filter((_, j) => j !== i))}
            className="inline-flex size-8 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink coarse:size-11"
          >
            <XMarkIcon aria-hidden="true" className="size-4" />
          </button>
        </div>
      ))}
      <div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => onChange([...value, { name: "", value: "", secret: false, saved: false }])}
        >
          Add a header
        </Button>
      </div>
    </div>
  );
}

type TestResult = ToolOutput<"providers.test">;

function TestLine({ label, step }: { label: string; step: TestResult["chat"] }) {
  const Icon = step.ok ? CheckCircleIcon : ExclamationTriangleIcon;
  return (
    <li className="flex items-start gap-2">
      <Icon
        aria-hidden="true"
        className={`mt-0.5 size-4 shrink-0 ${step.ok ? "text-accent-deep" : "text-error-ink"}`}
      />
      <span className="min-w-0 flex-1 text-ui text-ink">
        {label}: {step.ok ? "passed" : "failed"}
        <span className="font-mono text-micro text-ink-subtle"> {Math.round(step.latencyMs)} ms</span>
        {step.error ? <span className="block text-micro text-ink-muted">{step.error}</span> : null}
      </span>
    </li>
  );
}

/**
 * Add or change one provider (v1's OnlineModelEditor): a name and label, the base address of an OpenAI-compatible
 * endpoint, an optional key and extra headers (secret ones write-only), the models it offers with their settings
 * (discovered with GET /models or added by id), a connection test, and which spaces may use it. Editing with the
 * key left blank keeps the saved one.
 */
export function ProviderEditor({
  open,
  onOpenChange,
  provider,
  startKind = "openai_compatible",
  onSaved,
  availableSpaces,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The provider being changed; omit to add one. */
  provider?: ProviderInfo | undefined;
  startKind?: ProviderKind;
  onSaved?: () => void;
  availableSpaces?: Space[];
}) {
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
  const [spaceId, setSpaceId] = useState(provider?.spaceId ?? "");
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

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      wide
      title={
        editing
          ? `Change ${provider.label ?? provider.name}`
          : custom
            ? "Add OpenAI-compatible provider"
            : `Connect ${meta?.label ?? "a provider"}`
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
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
        {!editing ? (
          <Labeled label="Kind">
            <Select
              label="Kind"
              value={kind}
              onValueChange={(k) => {
                setKind(k);
                const next = KINDS.find((x) => x.value === k);
                if (next) setName(next.defaultName);
              }}
              options={KINDS}
            />
          </Labeled>
        ) : null}
        <div className="grid gap-4 sm:grid-cols-2">
          <Labeled label="Display name" hint="What the model picker groups its models under.">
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
          </Labeled>
          <Labeled label="Id" hint="Lowercase letters, digits, - and _. Models are id/model.">
            <input
              className={`${field} font-mono`}
              value={name}
              disabled={editing}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </Labeled>
        </div>
        {custom ? (
          <Labeled
            label="Base URL"
            hint="Ending in /v1. TurnPanel's server makes the calls, so localhost is the server's own computer."
          >
            <input
              className={field}
              type="url"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              required
              placeholder="https://gpu-box.example.org/v1"
            />
          </Labeled>
        ) : null}
        <Labeled
          label={custom ? "API key (optional)" : "API key"}
          hint={
            hasSavedKey
              ? "A key is saved. Leave this blank to keep it."
              : custom
                ? "Leave blank for a server that needs none. Write-only: it can't be shown again."
                : "Write-only: it can't be shown again."
          }
        >
          <input
            className={field}
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            required={!custom && !(editing && provider.hasKey)}
          />
        </Labeled>
        {custom && editing && provider.hasKey ? (
          <Check label="Forget the saved key" checked={clearKey} onCheckedChange={setClearKey} />
        ) : null}
        <Part
          label="Extra headers"
          hint="Such as OpenRouter's HTTP-Referer, or an organization or project id."
        >
          <Headers value={headers} onChange={setHeaders} />
        </Part>
        <Part label="Models to offer" hint="Only these show in the model picker.">
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="tonal"
                disabled={!canReach || discover.isPending}
                onClick={() => discover.mutate(target)}
              >
                {discover.isPending ? "Asking the provider" : "Discover models"}
              </Button>
              {discover.error ? (
                <span className="text-micro text-error-ink">{discover.error.message}</span>
              ) : null}
            </div>
            <ProviderModels value={models} onChange={setModels} discovered={discover.data?.models} />
          </div>
        </Part>
        {models.length > 0 ? (
          <section aria-label="Test connection" className="flex flex-col gap-2 rounded-sm bg-well p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-ui font-semibold text-ink">Test connection</span>
              {models.length > 1 ? (
                <Select
                  size="sm"
                  label="Model to test"
                  value={chosenTest?.id ?? ""}
                  onValueChange={setTestModel}
                  options={models.map((m) => ({ value: m.id, label: m.name ?? m.id }))}
                />
              ) : null}
              <Button
                size="sm"
                variant="neutral"
                disabled={!canReach || !chosenTest || test.isPending}
                onClick={() =>
                  chosenTest && test.mutate({ ...target, model: chosenTest.id, tools: chosenTest.tools })
                }
              >
                {test.isPending ? "Testing" : "Test connection"}
              </Button>
            </div>
            <p className="text-micro text-ink-subtle">
              Sends a tiny chat completion{chosenTest?.tools ? ", then a tool call" : ""}. Providers may
              charge for it.
            </p>
            {test.data ? (
              <ul aria-label="Test results" className="flex flex-col gap-1">
                <TestLine label="Chat" step={test.data.chat} />
                {test.data.tools ? <TestLine label="Tool call" step={test.data.tools} /> : null}
              </ul>
            ) : null}
            <Outcome error={test.error} />
          </section>
        ) : null}
        {custom ? (
          <Check
            label="Also serves the Responses API (/v1/responses)"
            checked={responsesApi}
            onCheckedChange={setResponsesApi}
          />
        ) : null}
        <Labeled label="Who can use it">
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
        </Labeled>
        {!spaceId ? (
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 text-micro font-semibold text-ink-subtle">Spaces that may use it</legend>
            <Check
              label="All spaces"
              checked={allowed === "all"}
              onCheckedChange={(on) => setAllowed(on ? "all" : [])}
            />
            {allowed !== "all"
              ? spaces.map((s) => (
                  <Check
                    key={s.id}
                    label={s.name}
                    checked={allowed.includes(s.id)}
                    onCheckedChange={(on) =>
                      setAllowed(on ? [...allowed, s.id] : allowed.filter((id) => id !== s.id))
                    }
                  />
                ))
              : null}
          </fieldset>
        ) : null}
        {models.some((m) => m.price && (m.price.inputPerMillion > 0 || m.price.outputPerMillion > 0)) ? (
          <Callout>
            Some of these models cost money per token. They are only used where someone chooses them;
            TurnPanel never switches a job to one on its own.
          </Callout>
        ) : null}
        <Outcome error={set.error} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={set.isPending}>
            {set.isPending ? "Saving" : "Save provider"}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}

/** A part of the form with several controls of its own, which a label can't wrap. */
function Part({ label, hint, children }: { label: string; hint: string; children: ReactNode }) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-2 text-ui font-medium text-ink-muted">{label}</legend>
      {children}
      <span className="text-micro text-ink-subtle">{hint}</span>
    </fieldset>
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
