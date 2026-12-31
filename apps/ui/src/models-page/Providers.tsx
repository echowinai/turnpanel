import {
  CpuChipIcon,
  GlobeAltIcon,
  PencilSquareIcon,
  PlusIcon,
  ServerStackIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { Button } from "../design/button";
import { formatTokens } from "../design/format";
import { Callout, Check, Chip, ConfirmDialog, Group, Loaded, Outcome } from "../design/kit";
import { Time } from "../design/time";
import { hostedReason } from "../models/availability";
import { useShellSpaces } from "../shell/context";
import { PiQuickStart } from "./PiQuickStart";
import { ProviderEditor } from "./ProviderEditor";
import { KINDS, type ProviderInfo, type ProviderKind } from "./provider-kinds";

/** A provider's use over the last 30 days, summed over its models and spaces. */
interface ProviderUsage {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  costUsd?: number;
  estimated: boolean;
}

function ProviderCard({
  focus,
  p,
  canChange,
  usage,
}: {
  focus: boolean;
  p: ProviderInfo;
  canChange: boolean;
  usage: ProviderUsage | undefined;
}) {
  const client = useQueryClient();
  const { spaces } = useShellSpaces();
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const remove = useToolMutation("providers.remove", {
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: toolKey("providers.list", null) });
      void client.invalidateQueries({ queryKey: ["tool", "models.list"] });
      setRemoving(false);
    },
  });
  const kind = KINDS.find((k) => k.value === p.kind);
  const isCustom = p.kind === "openai_compatible";
  const scope = p.spaceId
    ? `Only ${spaces.find((s) => s.id === p.spaceId)?.name ?? "one space"}`
    : "Whole organization";
  const Icon = isCustom ? ServerStackIcon : GlobeAltIcon;

  return (
    <li className="flex flex-col gap-3 rounded-lg border border-line bg-[color-mix(in_oklab,var(--color-well)_55%,var(--color-sheet))] p-4 transition-colors hover:border-[color-mix(in_oklab,var(--color-sky)_26%,var(--color-line))]">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-44 flex-1 items-start gap-3">
          <span
            aria-hidden="true"
            className={`mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-sm border ${
              isCustom
                ? "border-[color-mix(in_oklab,var(--color-accent)_32%,transparent)] bg-[color-mix(in_oklab,var(--color-accent)_10%,var(--color-sheet))] text-accent-deep"
                : "border-line bg-sheet text-ink-muted"
            }`}
          >
            <Icon className="size-4.5" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="truncate text-ui font-semibold text-ink">{p.label ?? p.name}</h3>
              {isCustom ? <Chip tone="splash">Custom</Chip> : null}
              <Chip tone={p.hasKey ? "success" : isCustom ? "neutral" : "warning"}>
                {p.hasKey ? "Key saved" : "No key"}
              </Chip>
            </div>
            <p className="mt-0.5 truncate font-mono text-micro text-ink-subtle">
              {kind?.label ?? p.kind}
              {p.label ? `, ${p.name}` : ""}
              {isCustom && p.baseUrl ? `, ${p.baseUrl}` : ""}
            </p>
          </div>
        </div>
        {canChange ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="sm"
              variant="neutral"
              autoFocus={focus}
              aria-label={`Change ${p.name}`}
              onClick={() => setEditing(true)}
            >
              <PencilSquareIcon className="size-3.5" aria-hidden="true" />
              <span>Change</span>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={`Remove ${p.name}`}
              onClick={() => setRemoving(true)}
            >
              <TrashIcon className="size-3.5" aria-hidden="true" />
              <span>Remove</span>
            </Button>
          </div>
        ) : null}
      </div>

      {/* Offered models */}
      {p.models.length === 0 ? (
        <p className="text-micro text-ink-muted">No models offered yet.</p>
      ) : (
        <div className="flex flex-col gap-1.5">
          <p className="sr-only">
            {p.models.length} offered: {p.models.map((m) => m.name ?? m.id).join(", ")}
          </p>
          <div className="flex flex-wrap items-center gap-1.5" aria-hidden="true">
            <span className="inline-flex items-center gap-1 text-micro font-medium text-ink-subtle">
              <CpuChipIcon className="size-3.5" />
              <span>{p.models.length} offered</span>
            </span>
            {p.models.slice(0, 8).map((m) => (
              <span
                key={m.id}
                className="inline-flex h-6 max-w-[16rem] items-center gap-1.5 rounded-full border border-line bg-sheet px-2.5 text-micro text-ink"
              >
                <span className="truncate font-medium">{m.name ?? m.id}</span>
                {m.contextLength ? (
                  <span className="shrink-0 font-mono text-[11px] text-ink-subtle">
                    {Math.round(m.contextLength / 1024)}K
                  </span>
                ) : null}
              </span>
            ))}
            {p.models.length > 8 ? (
              <span className="font-mono text-micro text-ink-subtle">+{p.models.length - 8} more</span>
            ) : null}
          </div>
        </div>
      )}

      {/* Usage + metadata footer */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-line/70 pt-2.5 text-micro text-ink-subtle">
        <span>
          {scope}.{" "}
          {p.lastUsedAt ? (
            <>
              Last used <Time iso={p.lastUsedAt} />.
            </>
          ) : (
            "Not used yet."
          )}
        </span>
        {usage && usage.requests > 0 ? (
          <span className="font-mono tabular-nums">
            Last 30 days: {usage.requests} {usage.requests === 1 ? "request" : "requests"},{" "}
            {formatTokens(usage.promptTokens)} in, {formatTokens(usage.completionTokens)} out
            {usage.costUsd !== undefined ? `, about $${usage.costUsd.toFixed(2)}` : ""}
            {usage.estimated ? " (some estimated)" : ""}.
          </span>
        ) : null}
      </div>

      {editing ? <ProviderEditor open onOpenChange={setEditing} provider={p} /> : null}
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={`Remove ${p.name}?`}
        confirmLabel="Remove provider"
        danger
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => remove.mutate({ name: p.name, ...(p.spaceId ? { spaceId: p.spaceId } : {}) })}
      >
        <p>
          Its models leave every model picker, and jobs using them will stop with a message saying to choose
          another model. The saved key and secret headers are deleted.
        </p>
      </ConfirmDialog>
    </li>
  );
}

/** TurnPanel-hosted models (models.md §6): whether they are on offer, and which spaces may use them. */
function HostedCard({ available, reason }: { available: boolean; reason: string | undefined }) {
  const client = useQueryClient();
  const can = useCan();
  const { spaces } = useShellSpaces();
  const mayChoose = can("models.hostedAccessSet");
  const access = useTool("models.hostedAccessGet", {}, { enabled: mayChoose && available });
  const save = useToolMutation("models.hostedAccessSet", {
    onSuccess: () => void client.invalidateQueries({ queryKey: toolKey("models.hostedAccessGet", null) }),
  });
  const allowed = access.data?.allowedSpaces;
  const all = allowed === "all";
  const chosen = Array.isArray(allowed) ? allowed : [];
  return (
    <li className="flex flex-col gap-3 rounded-lg border border-line bg-[color-mix(in_oklab,var(--color-well)_55%,var(--color-sheet))] p-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-40 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="text-ui font-semibold">TurnPanel-hosted models</h3>
            <Chip tone={available ? "success" : "neutral"}>{available ? "Available" : "Not available"}</Chip>
          </div>
          <p className="text-micro text-ink-subtle">
            Billed by usage through your TurnPanel account. Your prompts go to TurnPanel.
          </p>
        </div>
        <Link className="text-ui font-medium link" to="/settings/account">
          Account
        </Link>
      </div>
      {!available ? <p className="text-micro text-ink-muted">{hostedReason(reason)}</p> : null}
      {available && mayChoose ? (
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-micro font-semibold text-ink-subtle">Spaces that may use them</legend>
          {access.data ? (
            <>
              <Check
                label="All spaces"
                checked={all}
                disabled={save.isPending}
                onCheckedChange={(on) => save.mutate({ allowedSpaces: on ? "all" : [] })}
              />
              {!all
                ? spaces.map((s) => (
                    <Check
                      key={s.id}
                      label={s.name}
                      checked={chosen.includes(s.id)}
                      disabled={save.isPending}
                      onCheckedChange={(on) =>
                        save.mutate({
                          allowedSpaces: on ? [...chosen, s.id] : chosen.filter((id) => id !== s.id),
                        })
                      }
                    />
                  ))
                : null}
              {!all && chosen.length === 0 ? (
                <p className="text-micro text-ink-muted">No space can use hosted models yet.</p>
              ) : null}
            </>
          ) : (
            <p className="text-micro text-ink-subtle">Loading</p>
          )}
          <Outcome error={save.error ?? access.error} />
        </fieldset>
      ) : null}
    </li>
  );
}

/**
 * Online models (v1's providers panel): the providers with a key, each as a card with its status, and the ways
 * to connect another. Keys are write-only. TurnPanel-hosted models sit beside them with who may use them.
 */
export function Providers({
  hosted,
}: {
  hosted: { available: boolean; reason?: string | undefined } | undefined;
}) {
  const can = useCan();
  const providers = useTool("providers.list", {}, { enabled: can("providers.list") });
  const [params] = useSearchParams();
  const [adding, setAdding] = useState<ProviderKind | null>(null);
  const { spaces } = useShellSpaces();
  const canSet = can("providers.set");
  const requested = params.get("provider");
  const spaceId = params.get("space");
  const items = providers.data?.items ?? [];
  const target = requested
    ? (items.find((p) => p.name === requested && p.spaceId === spaceId) ??
      items.find((p) => p.name === requested && !p.spaceId))
    : undefined;
  const connected = new Set((providers.data?.items ?? []).map((p) => p.kind));
  const usageRows = useTool("providers.usage", { days: 30 }, { enabled: can("providers.list") });
  const usageOf = (p: ProviderInfo): ProviderUsage | undefined => {
    const rows = (usageRows.data?.items ?? []).filter(
      (r) => r.provider === p.name && (!p.spaceId || r.spaceId === p.spaceId),
    );
    if (rows.length === 0) return undefined;
    const priced = rows.filter((r) => r.costUsd !== undefined);
    return {
      requests: rows.reduce((n, r) => n + r.requests, 0),
      promptTokens: rows.reduce((n, r) => n + r.promptTokens, 0),
      completionTokens: rows.reduce((n, r) => n + r.completionTokens, 0),
      ...(priced.length > 0 ? { costUsd: priced.reduce((n, r) => n + (r.costUsd ?? 0), 0) } : {}),
      estimated: rows.some((r) => r.estimatedRequests > 0),
    };
  };
  return (
    <>
      <Group
        title="Online providers"
        note="Online models send your prompts to the provider. Keys are write-only and never leave the server."
      >
        {can("providers.list") ? (
          <Loaded
            query={providers}
            label="Loading providers"
            rows={2}
            empty={
              <p className="text-ui text-ink-muted">Choose your own endpoint or connect a provider below.</p>
            }
            isEmpty={(d) => d.items.length === 0}
          >
            {(d) => (
              <ul aria-label="Connected providers" className="flex flex-col gap-3">
                {(target ? [target, ...d.items.filter((p) => p !== target)] : d.items).map((p) => (
                  <ProviderCard
                    key={`${p.name}@${p.spaceId ?? ""}`}
                    focus={p === target}
                    p={p}
                    canChange={canSet}
                    usage={usageOf(p)}
                  />
                ))}
              </ul>
            )}
          </Loaded>
        ) : (
          <Callout>Only an organization admin can see or change provider keys.</Callout>
        )}
      </Group>
      {canSet ? (
        <Group
          title="Custom models"
          note="Your own models on any OpenAI-compatible API, self-hosted or through a gateway. Pi jobs can use them."
        >
          <div className="relative flex flex-col gap-3 rounded-lg border border-line bg-[linear-gradient(135deg,color-mix(in_oklab,var(--color-accent)_8%,var(--color-sheet)),color-mix(in_oklab,var(--color-well)_65%,var(--color-sheet)))] p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3">
              <span
                aria-hidden="true"
                className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-sm border border-[color-mix(in_oklab,var(--color-accent)_32%,transparent)] bg-[color-mix(in_oklab,var(--color-accent)_12%,var(--color-sheet))] text-accent-deep"
              >
                <ServerStackIcon className="size-5" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-ui font-semibold text-ink">OpenAI-compatible endpoint</p>
                <p className="mt-0.5 text-micro text-ink-muted">
                  {KINDS.find((k) => k.value === "openai_compatible")?.blurb}
                </p>
              </div>
            </div>
            <div className="shrink-0">
              <Button size="sm" variant="primary" onClick={() => setAdding("openai_compatible")}>
                <PlusIcon className="size-4" aria-hidden="true" />
                <span>Add OpenAI-compatible provider</span>
              </Button>
            </div>
          </div>
        </Group>
      ) : null}
      {canSet ? (
        <Group title="Connect a provider">
          <ul aria-label="Providers to connect" className="grid gap-3 sm:grid-cols-2">
            {KINDS.filter((k) => k.value !== "openai_compatible").map((k) => (
              <li
                key={k.value}
                className="flex flex-col gap-2.5 rounded-lg border border-line bg-[color-mix(in_oklab,var(--color-well)_55%,var(--color-sheet))] p-4"
              >
                <h3 className="text-ui font-semibold text-ink">{k.label}</h3>
                <p className="flex-1 text-micro text-ink-muted">
                  {k.blurb}
                  {k.keys ? (
                    <>
                      {" "}
                      Keys at{" "}
                      <a className="underline" href={k.keys.href} target="_blank" rel="noreferrer">
                        {k.keys.text}
                      </a>
                      .
                    </>
                  ) : null}
                </p>
                <div>
                  <Button
                    size="sm"
                    variant="tonal"
                    aria-label={`Connect ${k.label}`}
                    onClick={() => setAdding(k.value)}
                  >
                    {connected.has(k.value) ? "Add another" : "Connect"}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </Group>
      ) : null}
      {hosted ? (
        <Group title="TurnPanel-hosted">
          <ul aria-label="Hosted models" className="flex flex-col gap-3">
            <HostedCard available={hosted.available} reason={hosted.reason} />
          </ul>
        </Group>
      ) : null}
      {canSet && providers.data?.presets?.length ? (
        <PiQuickStart spaces={spaces} initialSpaceId={spaceId} />
      ) : null}
      {adding ? (
        <ProviderEditor
          open
          onOpenChange={(o) => !o && setAdding(null)}
          startKind={adding}
          initialSpaceId={spaceId}
        />
      ) : null}
    </>
  );
}
