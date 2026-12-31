import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { useTool, useToolMutation } from "../../api/hooks";
import { Button, field } from "../../design/button";
import { Labeled, Outcome, Select } from "../../design/kit";
import { OutcomeBlock, Rise, StepFooter, StepHeading } from "../../design/onboarding";
import { usableModel } from "../../models/availability";
import { PiQuickStart } from "../../models-page/PiQuickStart";
import { ConnectFlow } from "../../workspace/Account";
import { useSetup } from "../context";

type Kind = "openai_compatible" | "anthropic" | "openrouter" | "google";

/** Pi's models (screens.md section 3): a provider, an endpoint of your own, or a TurnPanel account. */
export function ModelsPage() {
  const { firstSpace: project, computer, advance, back, isLast, skipCost } = useSetup();
  const firstSpace = project ?? computer;
  const models = useTool("models.list", { spaceId: firstSpace?.id });
  const [added, setAdded] = useState<string[]>([]);
  const items = models.data?.items.filter(usableModel) ?? [];
  const providers = [
    ...new Set(items.filter((m) => m.kind !== "local" && m.provider).map((m) => m.provider)),
  ];
  return (
    <>
      <StepHeading
        title="Models"
        intro="Connect a provider or your own inference endpoint. Providers receive your prompts."
      />
      {providers.length > 0 || added.length > 0 ? (
        <Rise>
          <OutcomeBlock tone="success" title="Providers configured">
            {[...providers, ...added].join(", ")}
          </OutcomeBlock>
        </Rise>
      ) : null}
      <Rise className="flex flex-col gap-3">
        <h2 className="font-display text-h3 font-semibold">Your own provider</h2>
        <p className="text-ui text-ink-muted">The key is stored and never shown again.</p>
        <ProviderForm defaultKind="openai_compatible" onSaved={(line) => setAdded((a) => [...a, line])} />
        {firstSpace && <PiQuickStart spaces={[firstSpace]} />}
      </Rise>
      <Rise className="flex flex-col gap-3">
        <h2 className="font-display text-h3 font-semibold">A TurnPanel account</h2>
        <p className="text-ui text-ink-muted">
          With the add-on, an account can provide hosted models and remote access. Some features require a
          paid plan.
        </p>
        <ConnectFlow />
      </Rise>
      <StepFooter
        onBack={() => back("models")}
        onSkip={() => advance("models", "skipped")}
        skipNote={skipCost("models")}
        primary={
          <Button variant="primary" disabled={!items.length} onClick={() => advance("models", "done")}>
            {isLast("models") ? "Finish" : "Continue"}
          </Button>
        }
      />
    </>
  );
}

/**
 * A model provider for pi (`providers.set`): Anthropic, OpenRouter, Google, or any OpenAI-compatible endpoint, with
 * its key and the models to offer. `onSaved` gets a line saying what was added.
 */
export function ProviderForm({
  defaultKind = "anthropic",
  onSaved,
}: {
  defaultKind?: Kind;
  onSaved?: (line: string) => void;
}) {
  const { firstSpace, computer } = useSetup();
  const target = firstSpace ?? computer;
  const client = useQueryClient();
  const set = useToolMutation("providers.set");
  const [name, setName] = useState("");
  const [kind, setKind] = useState<Kind>(defaultKind);
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [modelNames, setModelNames] = useState("");
  const [added, setAdded] = useState<string[]>([]);
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (set.isPending || !modelNames.split(/[,\n]/).some((m) => m.trim())) return;
    set.mutate(
      {
        name,
        kind,
        createOnly: true,
        ...(target ? { spaceId: target.id } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        models: modelNames
          .split(/[\n,]+/)
          .map((m) => m.trim())
          .filter(Boolean),
      },
      {
        onSuccess: (p) => {
          const line = `${p.name} (${p.models.length} ${p.models.length === 1 ? "model" : "models"})`;
          setAdded((a) => [...a, line]);
          onSaved?.(line);
          setApiKey("");
          setName("");
          void client.invalidateQueries({ queryKey: ["tool", "models.list"] });
        },
      },
    );
  };
  return (
    <form className="flex flex-col gap-3" onSubmit={save}>
      <p className="text-ui text-ink-muted">
        {target ? `Everyone in ${target.name}` : "Everyone in this organization"} can use this provider.
        Prompts and files in context may reach its endpoint.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Labeled label="Provider name">
          <input
            className={field}
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            placeholder={kind === "openai_compatible" ? "my-endpoint" : "anthropic"}
          />
        </Labeled>
        <Labeled label="Kind">
          <Select
            label="Kind"
            value={kind}
            onValueChange={(k: Kind) => {
              setApiKey("");
              setBaseUrl("");
              setKind(k);
            }}
            options={[
              { value: "anthropic", label: "Anthropic" },
              { value: "openai_compatible", label: "OpenAI-compatible" },
              { value: "openrouter", label: "OpenRouter" },
              { value: "google", label: "Google" },
            ]}
          />
        </Labeled>
      </div>
      {kind === "openai_compatible" ? (
        <Labeled label="Address">
          <input
            className={field}
            type="url"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            required
            placeholder="https://models.example.org/v1"
          />
        </Labeled>
      ) : null}
      <Labeled label={kind === "openai_compatible" ? "API key (optional)" : "API key"}>
        <input
          className={field}
          type="password"
          autoComplete="off"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          required={kind !== "openai_compatible"}
        />
      </Labeled>
      <Labeled label="Models to offer" hint="One per line or separated by commas.">
        <textarea
          className={`${field} h-auto min-h-16 py-3`}
          value={modelNames}
          onChange={(e) => setModelNames(e.target.value)}
        />
      </Labeled>
      <Outcome error={set.error} done={added.length ? `Saved: ${added.join(", ")}.` : undefined} />
      <Button
        type="submit"
        variant="neutral"
        className="self-start"
        disabled={set.isPending || !modelNames.split(/[,\n]/).some((m) => m.trim())}
      >
        {set.isPending ? "Saving" : "Save provider"}
      </Button>
    </form>
  );
}
