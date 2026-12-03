import { useQueryClient } from "@tanstack/react-query";
import type { HarnessCommand, Job, Space } from "@turnpanel/api";
import { useCallback, useEffect, useMemo } from "react";
import { useNavigate } from "react-router";
import { useActions } from "../actions/context";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { formatTokens } from "../design/format";
import { toast } from "../design/toast";
import type { Snapshot } from "../jobs/transcript";
import { useJobArchive } from "../jobs/useJobArchive";
import { useJobPins } from "../sidebar/pins";
import { ALWAYS_ALLOW_WARNING, confirmTypedAlwaysAllow } from "./always-allow";
import type { SlashCommand, SlashSuggestion } from "./slash";
import { type JobCommandControls, pickSuggestion, turnPanelCommands } from "./turnpanel-commands";

type HarnessInfo = ToolOutput<"harnesses.list">["items"][number];

/**
 * An open job's "/" commands (harnesses.md section 10): what its harness reported (`jobs.commands`, refetched when the
 * job's stream says the list changed) and TurnPanel's, with this job's controls behind them through the same tools
 * its buttons use.
 */
export function useJobCommands(o: {
  space: Space;
  jobId: string;
  job: Job | null | undefined;
  harness: HarnessInfo | undefined;
  snapshot: Snapshot;
  turnActive: boolean;
  canAct: boolean;
  ownJob: boolean;
  onStop: () => Promise<unknown>;
}): {
  harnessCommands: readonly HarnessCommand[];
  known: boolean;
  turnpanel: (openMenu: () => void) => SlashCommand[];
} {
  const { space, jobId, job, harness, snapshot, turnActive, canAct, ownJob, onStop } = o;
  const client = useQueryClient();
  const can = useCan(space);
  const actions = useActions();
  const navigate = useNavigate();
  const listed = useTool("jobs.commands", { jobId }, { space: space.id, staleTime: 60_000 });
  // The job's stream says the harness reported a new list: ask again, so the project's own commands come with it.
  const live = snapshot.commands;
  useEffect(() => {
    if (live) void client.invalidateQueries({ queryKey: toolKey("jobs.commands", space.id, { jobId }) });
  }, [live, client, space.id, jobId]);
  const harnessCommands = listed.data?.commands ?? live ?? [];
  const known = live !== null || Boolean(listed.data?.at);

  const ownModels = harness?.capabilities.anyModel === true;
  const harnessModels = useTool(
    "harnesses.models",
    { harness: harness?.id ?? "" },
    { space: space.id, enabled: Boolean(harness) && !ownModels, staleTime: 60_000 },
  );
  const turnpanelModels = useTool(
    "models.list",
    { spaceId: space.id },
    { enabled: ownModels, staleTime: 60_000 },
  );
  const harnesses = useTool("harnesses.list", {}, { space: space.id });
  const apps = useTool("apps.list", {}, { space: space.id, enabled: can("apps.list") });
  const { isPinned, setPinned } = useJobPins(space.id);

  const setModel = useToolMutation("jobs.setModel", { space: space.id });
  const switchHarness = useToolMutation("jobs.switchHarness", { space: space.id });
  const setMode = useToolMutation("jobs.setPermissionMode", { space: space.id });
  const compact = useToolMutation("jobs.compact", { space: space.id });
  const archive = useJobArchive();
  const rename = useToolMutation("jobs.rename", { space: space.id });
  const fork = useToolMutation("jobs.fork", { space: space.id });

  const models = useMemo<SlashSuggestion[]>(
    () =>
      ownModels
        ? (turnpanelModels.data?.items ?? []).map((m) => ({ value: m.id, label: m.name }))
        : (harnessModels.data?.items ?? []).map((m) => ({
            value: m.id,
            label: m.label,
            description: m.description,
          })),
    [ownModels, turnpanelModels.data, harnessModels.data],
  );
  const otherHarnesses = useMemo<SlashSuggestion[]>(
    () =>
      (harnesses.data?.items ?? [])
        .filter((h) => h.installed && h.id !== harness?.id)
        .map((h) => ({ value: h.id, label: h.label, description: `Move this job to ${h.label}` })),
    [harnesses.data, harness?.id],
  );
  const modes = useMemo<SlashSuggestion[]>(
    () =>
      (harness?.permissionModes ?? []).map((m) => ({
        value: m.id,
        label: m.label,
        description: m.description,
      })),
    [harness],
  );

  const ownerOrAdmin = ownJob || can("harnesses.setPermissionMode");
  const usage = snapshot.usage;
  const earlier = snapshot.earlier;
  const pinned = isPinned(jobId);
  const turnpanel = useCallback(
    (openMenu: () => void): SlashCommand[] => {
      const controls: JobCommandControls = {
        jobId,
        workdir: job?.workdir,
        turnActive,
        model:
          canAct && harness?.capabilities.modelSwitch
            ? {
                suggestions: [...models, ...otherHarnesses],
                run: async (value) => {
                  const model = pickSuggestion(models, value);
                  if (model) {
                    await setModel.mutateAsync({ jobId, model: model.value });
                    toast(`Model changed to ${model.label ?? model.value}`);
                    return;
                  }
                  const other = pickSuggestion(otherHarnesses, value);
                  if (!other) throw new Error(`There's no model or harness called "${value}".`);
                  if (turnActive)
                    throw new Error("A job moves to another harness between turns. Try once this one ends.");
                  await switchHarness.mutateAsync({ jobId, harness: other.value });
                  toast(`Moved to ${other.label ?? other.value}`);
                },
              }
            : undefined,
        permissions:
          canAct && harness && modes.length > 0
            ? {
                suggestions: modes,
                run: async (value) => {
                  if (!harness.capabilities.permissionSwitch)
                    throw new Error(
                      `${harness.label} can't change this in a running job. Start a new job to use another mode.`,
                    );
                  if (!ownerOrAdmin || !can("jobs.setPermissionMode"))
                    throw new Error(
                      "Only the person who started this job, or this space's admins, can change its permission mode.",
                    );
                  const mode = pickSuggestion(modes, value);
                  if (!mode) throw new Error(`${harness.label} has no mode called "${value}".`);
                  const risky = harness.permissionModes.find((m) => m.id === mode.value)?.risk === "high";
                  if (risky && !confirmTypedAlwaysAllow(`job:${jobId}`))
                    throw new Error(`${ALWAYS_ALLOW_WARNING} Run the command again to use ${mode.label}.`);
                  const r = await setMode.mutateAsync({ jobId, mode: mode.value });
                  toast(
                    r.applies === "next_turn"
                      ? `${mode.label} applies from the next turn`
                      : `Permission mode changed to ${mode.label}`,
                  );
                },
              }
            : undefined,
        compact:
          canAct && harness?.capabilities.compaction
            ? async () => {
                await compact.mutateAsync({ jobId });
                toast("Compacting the conversation");
              }
            : undefined,
        stop: canAct ? onStop : undefined,
        archive:
          canAct && can("jobs.archive")
            ? async () => {
                await archive.mutateAsync({ space: space.id, jobId });
                toast("Job archived");
              }
            : undefined,
        pin: { pinned, toggle: () => setPinned(jobId, !pinned) },
        rename:
          canAct && can("jobs.rename")
            ? async (title) => {
                if (!title) throw new Error("Type the new title after /rename.");
                await rename.mutateAsync({ jobId, title });
              }
            : undefined,
        fork:
          canAct && can("jobs.fork") && harness?.capabilities.rewind
            ? async () => {
                const copy = await fork.mutateAsync({ jobId });
                navigate(`/spaces/${space.id}/jobs/${copy.id}`);
              }
            : undefined,
        usage: () => {
          const input = usage.inputTokens + (earlier?.inputTokens ?? 0);
          const output = usage.outputTokens + (earlier?.outputTokens ?? 0);
          const cost =
            usage.costUsd === null && (earlier?.costUsd ?? null) === null
              ? null
              : (usage.costUsd ?? 0) + (earlier?.costUsd ?? 0);
          toast({
            title: "This job's usage",
            body:
              input || output
                ? `${formatTokens(input)} tokens in, ${formatTokens(output)} out${cost !== null ? `, $${cost.toFixed(2)}` : ""}.`
                : "Nothing reported yet.",
          });
        },
      };
      return turnPanelCommands({ actions, job: controls, apps: apps.data?.items, openMenu });
    },
    [
      jobId,
      job?.workdir,
      turnActive,
      canAct,
      harness,
      models,
      otherHarnesses,
      modes,
      ownerOrAdmin,
      can,
      onStop,
      pinned,
      setPinned,
      usage,
      earlier,
      actions,
      apps.data,
      navigate,
      space.id,
      setModel,
      switchHarness,
      setMode,
      compact,
      archive,
      rename,
      fork,
    ],
  );
  return { harnessCommands, known, turnpanel };
}

/** The new job page's "/" commands: the harness's last reported ones and TurnPanel's that need no job. */
export function useNewJobCommands(o: {
  space: Space;
  harness: string | undefined;
  workdir?: string | undefined;
}): {
  harnessCommands: readonly HarnessCommand[];
  known: boolean;
  turnpanel: (openMenu: () => void) => SlashCommand[];
} {
  const { space, harness, workdir } = o;
  const can = useCan(space);
  const actions = useActions();
  const listed = useTool(
    "jobs.commands",
    { harness: harness ?? "", ...(workdir ? { workdir } : {}) },
    { space: space.id, enabled: Boolean(harness), staleTime: 60_000 },
  );
  const apps = useTool("apps.list", {}, { space: space.id, enabled: can("apps.list") });
  const turnpanel = useCallback(
    (openMenu: () => void) =>
      // A new job is already being started here.
      turnPanelCommands({ actions, apps: apps.data?.items, openMenu }).filter((c) => c.name !== "new"),
    [actions, apps.data],
  );
  return { harnessCommands: listed.data?.commands ?? [], known: Boolean(listed.data?.at), turnpanel };
}
