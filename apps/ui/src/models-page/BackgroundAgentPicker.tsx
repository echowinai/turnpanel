import {
  ArrowTopRightOnSquareIcon,
  CheckIcon,
  ChevronDownIcon,
  Cog6ToothIcon,
  CpuChipIcon,
  ExclamationTriangleIcon,
  NoSymbolIcon,
  SparklesIcon,
  UserCircleIcon,
  WrenchScrewdriverIcon,
} from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { findHarness, spaceTools } from "@turnpanel/api";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { useSession } from "../auth/session";
import { Button } from "../design/button";
import { Callout, Chip, Loaded, Outcome } from "../design/kit";
import { HarnessLogo } from "../harnesses/HarnessLogo";
import { needsSignIn } from "../harnesses/harness";
import { HarnessModelPicker } from "../models/HarnessModelPicker";
import { ModelPicker } from "../models/ModelPicker";
import { backgroundAgentSettingsPath } from "../settings/background-agent-link";

const TILE_BASE =
  "flex h-full min-w-0 items-center gap-3 rounded-md border p-3 text-left transition-[background-color,border-color,box-shadow] duration-[140ms] focus:outline-none focus-visible:ring-2 focus-visible:ring-sky/40 disabled:cursor-default disabled:opacity-60 pointer-coarse:min-h-11";

const tileFace = (selected: boolean, tone: "accent" | "neutral" = "accent"): string =>
  `${TILE_BASE} ${
    selected
      ? tone === "neutral"
        ? "border-[color-mix(in_oklab,var(--color-ink-muted)_45%,transparent)] bg-[color-mix(in_oklab,var(--color-well)_85%,var(--color-sheet))] shadow-[0_0_0_2px_color-mix(in_oklab,var(--color-ink-muted)_12%,transparent)]"
        : "border-[color-mix(in_oklab,var(--color-accent)_48%,transparent)] bg-[linear-gradient(135deg,color-mix(in_oklab,var(--color-accent)_12%,var(--color-sheet)),color-mix(in_oklab,var(--color-sky)_7%,var(--color-sheet)))] shadow-[0_0_0_3px_color-mix(in_oklab,var(--color-accent)_10%,transparent)]"
      : "border-line bg-well/75 hover:bg-wash"
  }`;

/**
 * Compact read-only status summary for a space's background agent, used in Space Settings > Models so
 * there is one canonical background-agent editor (Settings > Models > Background) with a direct crosslink.
 */
export function BackgroundAgentSummary({ spaceId }: { spaceId: string }) {
  const settings = useTool("space.settings.get", {}, { space: spaceId });
  const managePath = backgroundAgentSettingsPath(spaceId);

  return (
    <Loaded query={settings} label="Loading background agent status" rows={1}>
      {(s) => {
        const agent = s.backgroundAgent;
        const harnessLabel = agent ? (findHarness(agent.harness)?.label ?? agent.harness) : null;
        const status =
          agent === null
            ? {
                label: "Off",
                tone: "neutral" as const,
                detail: "Background memory and skill upkeep is paused.",
              }
            : agent
              ? {
                  label: "Active",
                  tone: "success" as const,
                  detail: agent.model
                    ? `${harnessLabel} · ${agent.model}`
                    : `${harnessLabel} · default model`,
                }
              : s.backgroundModel
                ? {
                    label: "Legacy provider",
                    tone: "splash" as const,
                    detail: `Using ${s.backgroundModel}. Switch to a signed-in agent anytime.`,
                  }
                : {
                    label: "Needs setup",
                    tone: "warning" as const,
                    detail: "No background agent chosen yet for this space.",
                  };

        return (
          <div className="flex flex-col gap-3 rounded-lg border border-line bg-[color-mix(in_oklab,var(--color-well)_55%,var(--color-sheet))] p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3">
              <span
                aria-hidden="true"
                className={`mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-sm border ${
                  agent
                    ? "border-[color-mix(in_oklab,var(--color-accent)_32%,transparent)] bg-[color-mix(in_oklab,var(--color-accent)_10%,var(--color-sheet))] text-accent-deep"
                    : "border-line bg-sheet text-ink-muted"
                }`}
              >
                {agent ? (
                  <HarnessLogo id={agent.harness} label={harnessLabel ?? agent.harness} className="size-5" />
                ) : agent === null ? (
                  <NoSymbolIcon className="size-4.5" />
                ) : (
                  <SparklesIcon className="size-4.5" />
                )}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-ui font-semibold text-ink">{harnessLabel ?? "Background agent"}</span>
                  <Chip tone={status.tone}>{status.label}</Chip>
                </div>
                <p className="mt-0.5 text-micro text-ink-muted">{status.detail}</p>
              </div>
            </div>
            <div className="shrink-0">
              <Link
                to={managePath}
                className="inline-flex min-h-9 items-center justify-center gap-1.5 rounded-sm border border-line bg-sheet px-3.5 py-1.5 text-ui font-medium text-ink transition-colors hover:bg-wash focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/40 coarse:min-h-11"
              >
                <span>Configure in Models</span>
                <ArrowTopRightOnSquareIcon className="size-3.5 text-ink-muted" aria-hidden="true" />
              </Link>
            </div>
          </div>
        );
      }}
    </Loaded>
  );
}

/**
 * Visual background-agent picker for one space: tactile harness choice tiles (plus an explicit Off tile),
 * inline model choice tiles when an agent is active, reconnect / ownership banners, and a quiet legacy
 * provider disclosure. Used on Settings > Models > Background and during initial onboarding.
 */
export function BackgroundAgentPicker({
  spaceId,
  mayEdit,
  legacy = true,
}: {
  spaceId: string;
  mayEdit: boolean;
  legacy?: boolean;
}) {
  const me = useSession().data;
  const can = useCan();
  const navigate = useNavigate();
  const [showLegacy, setShowLegacy] = useState(false);
  const client = useQueryClient();
  const settings = useTool("space.settings.get", {}, { space: spaceId });
  const harnesses = useTool("harnesses.list", {}, { space: spaceId });
  const save = useToolMutation("space.settings.set", {
    space: spaceId,
    onSuccess: () => void client.invalidateQueries({ queryKey: toolKey("space.settings.get", spaceId) }),
  });
  const eligible = (harnesses.data?.items ?? []).filter((h) => h.installed && !needsSignIn(h, me?.id ?? ""));

  return (
    <Loaded query={settings} label="Loading the background agent">
      {(s) => {
        const agent = s.backgroundAgent;
        const current = eligible.find((h) => h.id === agent?.harness);
        const editable = mayEdit && !save.isPending;
        const selectableHarnesses = spaceTools.BACKGROUND_HARNESSES.filter(
          (id) => eligible.some((h) => h.id === id) || id === agent?.harness,
        );
        const hasEligible = eligible.some((h) => spaceTools.BACKGROUND_HARNESSES.some((id) => h.id === id));

        const pickHarness = (id: string) => {
          if (!editable) return;
          if (id === "off") {
            save.mutate({ backgroundAgent: null });
            return;
          }
          const parsed = spaceTools.backgroundAgentChoice.safeParse({ harness: id, model: null });
          if (parsed.success && eligible.some((h) => h.id === id)) {
            save.mutate({ backgroundAgent: parsed.data });
          }
        };

        return (
          <div className="@container flex min-w-0 flex-col gap-4">
            {mayEdit && agent === undefined ? (
              <Callout tone="info">
                Choose a signed-in agent below to run memory and skill upkeep, or select Off to pause
                background work.
              </Callout>
            ) : null}

            {/* 1. Visual Harness + Off choice tiles */}
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-micro font-semibold text-ink-muted">Agent</span>
                {agent === undefined && s.backgroundModel ? (
                  <span className="font-mono text-micro text-ink-subtle">
                    Legacy fallback active: {s.backgroundModel}
                  </span>
                ) : null}
              </div>
              <div
                role="radiogroup"
                aria-label="Background agent"
                className="grid auto-rows-fr grid-cols-1 gap-2 @[24rem]:grid-cols-2 @[44rem]:grid-cols-3"
              >
                {selectableHarnesses.map((id) => {
                  const harness = eligible.find((h) => h.id === id);
                  const selected = agent?.harness === id;
                  const label = harness?.label ?? findHarness(id)?.label ?? id;
                  const subtitle =
                    id === "pi"
                      ? "Space & custom models"
                      : harness
                        ? "Signed in · uses account limits"
                        : "Reconnect required";
                  return (
                    /* biome-ignore lint/a11y/useSemanticElements: visual choice tile with logo and status line */
                    <button
                      key={id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={!editable || (!harness && !selected)}
                      onClick={() => pickHarness(id)}
                      className={tileFace(selected, "accent")}
                    >
                      <span
                        aria-hidden="true"
                        className={`flex size-8 shrink-0 items-center justify-center rounded-sm border ${
                          selected
                            ? "border-[color-mix(in_oklab,var(--color-accent)_34%,transparent)] bg-[color-mix(in_oklab,var(--color-accent)_14%,var(--color-sheet))] text-accent-deep"
                            : "border-line bg-sheet text-ink-muted"
                        }`}
                      >
                        <HarnessLogo id={id} label={label} className="size-4.5" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5 text-ui font-semibold text-ink">
                          <span className="truncate">{label}</span>
                          {selected ? (
                            <CheckIcon className="size-4 shrink-0 text-accent-deep" aria-hidden="true" />
                          ) : null}
                        </span>
                        <span className="block truncate text-micro text-ink-subtle">{subtitle}</span>
                      </span>
                    </button>
                  );
                })}

                {/* Explicit Off tile */}
                {/* biome-ignore lint/a11y/useSemanticElements: visual choice tile representing Off */}
                <button
                  type="button"
                  role="radio"
                  aria-checked={agent === null}
                  disabled={!editable}
                  onClick={() => pickHarness("off")}
                  className={tileFace(agent === null, "neutral")}
                >
                  <span
                    aria-hidden="true"
                    className={`flex size-8 shrink-0 items-center justify-center rounded-sm border ${
                      agent === null
                        ? "border-line bg-sheet text-ink"
                        : "border-line bg-sheet text-ink-subtle"
                    }`}
                  >
                    <NoSymbolIcon className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 text-ui font-semibold text-ink">
                      <span>Off</span>
                      {agent === null ? (
                        <CheckIcon className="size-4 shrink-0 text-ink" aria-hidden="true" />
                      ) : null}
                    </span>
                    <span className="block truncate text-micro text-ink-subtle">No background runs</span>
                  </span>
                </button>
              </div>
            </div>

            {/* Reconnect warning when the selected harness is signed out */}
            {agent && me?.id === agent.personId && !current && harnesses.isSuccess ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[color-mix(in_oklab,var(--color-warning)_36%,transparent)] bg-[color-mix(in_oklab,var(--color-warning)_10%,var(--color-sheet))] px-3.5 py-2.5">
                <div className="flex min-w-0 items-center gap-2 text-ui text-warning-ink">
                  <ExclamationTriangleIcon className="size-4 shrink-0" aria-hidden="true" />
                  <span>
                    Reconnect {findHarness(agent.harness)?.label ?? agent.harness} to resume background work.
                  </span>
                </div>
                <Link
                  to={`/spaces/${spaceId}/settings/tools`}
                  className="text-micro font-semibold text-warning-ink underline underline-offset-2"
                >
                  Open Harnesses
                </Link>
              </div>
            ) : null}

            {/* No signed-in agents available yet */}
            {mayEdit && !hasEligible ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed border-line bg-well/45 px-3.5 py-2.5 text-ui text-ink-muted">
                <span>No signed-in agents are ready in this space yet.</span>
                <Link
                  to={`/spaces/${spaceId}/settings/tools`}
                  className="inline-flex items-center gap-1 font-medium text-splash-ink hover:underline"
                >
                  <WrenchScrewdriverIcon className="size-3.5" aria-hidden="true" />
                  <span>Connect an agent in Tools</span>
                </Link>
              </div>
            ) : null}

            {/* 2. Inline Model picker for the active agent */}
            {agent?.harness === "pi" && me?.id === agent.personId && mayEdit ? (
              <div className="flex flex-col gap-3 rounded-md border border-line bg-[color-mix(in_oklab,var(--color-well)_44%,var(--color-sheet))] p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <CpuChipIcon className="size-4 text-ink-muted" aria-hidden="true" />
                    <span className="text-ui font-semibold text-ink">Model for background runs</span>
                  </div>
                  {can("providers.set") ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="border border-line/80 bg-sheet/80 hover:bg-wash"
                      onClick={() => navigate("/settings/models?tab=providers")}
                    >
                      <Cog6ToothIcon className="size-3.5" aria-hidden="true" />
                      <span>Custom models</span>
                    </Button>
                  ) : null}
                </div>
                <ModelPicker
                  presentation="tiles"
                  label="Background agent model"
                  spaceId={spaceId}
                  value={agent.model}
                  allowDefault
                  defaultLabel="Choose automatically"
                  onChange={(model) => {
                    if (editable) save.mutate({ backgroundAgent: { harness: "pi", model } });
                  }}
                />
              </div>
            ) : null}

            {agent && agent.harness !== "pi" && current && me?.id === agent.personId && mayEdit ? (
              <div className="flex flex-col gap-3 rounded-md border border-line bg-[color-mix(in_oklab,var(--color-well)_44%,var(--color-sheet))] p-3.5">
                <div className="flex items-center gap-2">
                  <CpuChipIcon className="size-4 text-ink-muted" aria-hidden="true" />
                  <span className="text-ui font-semibold text-ink">Model for background runs</span>
                </div>
                <HarnessModelPicker
                  presentation="tiles"
                  label="Background agent model"
                  spaceId={spaceId}
                  harness={current}
                  value={agent.model}
                  options={agent.modelOptions}
                  onChange={(id, modelOptions) => {
                    if (editable)
                      save.mutate({
                        backgroundAgent: {
                          harness: agent.harness,
                          model: id === "default" ? null : id,
                          modelOptions,
                        },
                      });
                  }}
                />
              </div>
            ) : null}

            {/* Ownership transfer banner when another admin configured the agent */}
            {agent && me?.id !== agent.personId && current && mayEdit ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-line bg-well/55 px-3.5 py-2.5">
                <div className="flex min-w-0 items-center gap-2 text-micro text-ink-muted">
                  <UserCircleIcon className="size-4 shrink-0 text-ink-subtle" aria-hidden="true" />
                  <span>
                    Currently runs under another admin's {findHarness(agent.harness)?.label ?? agent.harness}{" "}
                    account.
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="tonal"
                  disabled={!editable}
                  onClick={() =>
                    save.mutate({
                      backgroundAgent: {
                        harness: agent.harness,
                        model: agent.model,
                        modelOptions: agent.modelOptions,
                      },
                    })
                  }
                >
                  {agent.harness === "pi" ? "Use my account" : "Use my sign-in"}
                </Button>
              </div>
            ) : null}

            {/* 3. Quiet legacy provider disclosure */}
            {mayEdit && legacy ? (
              <div className="border-t border-line/70 pt-3">
                <button
                  type="button"
                  aria-expanded={showLegacy}
                  onClick={() => setShowLegacy((v) => !v)}
                  className="inline-flex items-center gap-1.5 text-micro font-medium text-ink-subtle transition-colors hover:text-ink"
                >
                  <ChevronDownIcon
                    className={`size-3.5 transition-transform ${showLegacy ? "" : "-rotate-90"}`}
                    aria-hidden="true"
                  />
                  <span>Legacy provider model</span>
                  {s.backgroundModel ? (
                    <span className="rounded-full border border-line bg-well px-2 py-0.5 font-mono text-[11px] text-ink-muted">
                      {s.backgroundModel}
                    </span>
                  ) : null}
                </button>
                {showLegacy ? (
                  <div className="mt-2.5 flex flex-col gap-2.5 rounded-md border border-line bg-well/45 p-3">
                    <p className="text-micro text-ink-subtle">
                      Fallback path for older provider-only setups. Choosing a signed-in agent above replaces
                      it.
                    </p>
                    <ModelPicker
                      label="Legacy background model"
                      spaceId={spaceId}
                      value={s.backgroundModel ?? null}
                      allowDefault
                      defaultLabel="None"
                      onChange={(id) => {
                        if (editable) save.mutate({ backgroundModel: id });
                      }}
                    />
                    {agent !== undefined && s.backgroundModel ? (
                      <div>
                        <Button
                          size="sm"
                          variant="neutral"
                          disabled={!editable}
                          onClick={() => save.mutate({ backgroundModel: s.backgroundModel })}
                        >
                          Use saved provider model
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            <Outcome error={save.error} />
          </div>
        );
      }}
    </Loaded>
  );
}
