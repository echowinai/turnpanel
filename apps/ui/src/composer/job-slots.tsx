import { CpuChipIcon } from "@heroicons/react/24/outline";
import type { ModelOptions, Space } from "@turnpanel/api";
import type { ReactNode } from "react";
import { useCan } from "../api/capabilities";
import { useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { toast } from "../design/toast";
import type { ComposerCapabilities, ComposerSlots } from "../jobs/Composer";
import { HarnessModelPicker } from "../models/HarnessModelPicker";
import { ModelPicker } from "../models/ModelPicker";
import { FolderChip } from "./FolderControl";
import { COMPOSER_MODEL_CHIP } from "./faces";
import { PermissionControl } from "./PermissionControl";
import { ToolsMenu } from "./ToolsMenu";

type HarnessInfo = ToolOutput<"harnesses.list">["items"][number];

/** A model chip that can't be changed: same face, no menu, the model's name where it fits. */
export function StaticModelChip({ label, presentation }: { label: string; presentation: "chip" | "row" }) {
  if (presentation === "row")
    return (
      <div className="flex h-10 w-full min-w-0 items-center gap-2 rounded-sm bg-well px-3 text-ui text-ink pointer-coarse:h-11">
        <CpuChipIcon className="h-4 w-4 shrink-0 text-ink-muted" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      </div>
    );
  return (
    <span
      title={`Model: ${label}`}
      className={`${COMPOSER_MODEL_CHIP} cursor-default hover:!bg-transparent`}
      role="img"
      aria-label={`Model: ${label}`}
    >
      <CpuChipIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span className="hidden truncate @min-[640px]/composer:inline">{label}</span>
    </span>
  );
}

/**
 * What an open job puts in the composer's controls: the model chip (switching through `jobs.setModel` where the
 * harness can), the permission shield (switching through `jobs.setPermissionMode` where the harness can and the
 * person may: the job's owner or a space admin; otherwise it says why), the working
 * folder it started in, and the sliders menu with Compact (`jobs.compact`). Nothing here is drawn for a control
 * the harness or the person's role can't use.
 */
export function useJobComposerSlots({
  space,
  spaceId,
  jobId,
  harness,
  capabilities,
  model,
  modelOptions,
  permissionMode,
  workdir,
  canAct,
  ownJob = false,
  newJobHref,
}: {
  /** The space's role decides whether the person may change the permission mode. */
  space?: Pick<Space, "role"> | undefined;
  spaceId: string;
  jobId: string;
  harness: HarnessInfo | undefined;
  capabilities: ComposerCapabilities;
  model: string | null | undefined;
  /** The options chosen for a harness's own model (effort and the like). */
  modelOptions?: ModelOptions | undefined;
  permissionMode: string | null | undefined;
  workdir: string | null | undefined;
  canAct: boolean;
  /** The person started this job: they may change its permission mode, as a space admin may any job's. */
  ownJob?: boolean;
  newJobHref: string;
}): ComposerSlots {
  const setModel = useToolMutation("jobs.setModel", { space: spaceId });
  const compact = useToolMutation("jobs.compact", { space: spaceId });
  const failed = (title: string) => (e: Error) => toast({ title, body: e.message, tone: "error" });
  const label = model ?? harness?.label ?? "Default model";

  const modelSlot = (presentation: "chip" | "row"): ReactNode => {
    if (!capabilities.modelSwitch || !canAct)
      return <StaticModelChip label={label} presentation={presentation} />;
    // A harness with its own models lists those; only pi takes TurnPanel's (harnesses.md section 3, Models).
    if (harness && !harness.capabilities.anyModel)
      return (
        <HarnessModelPicker
          presentation={presentation}
          spaceId={spaceId}
          harness={harness}
          value={model ?? null}
          options={modelOptions}
          onChange={(id, options) =>
            setModel.mutate(
              { jobId, model: id, ...(Object.keys(options).length > 0 ? { modelOptions: options } : {}) },
              { onError: failed("Couldn't switch the model") },
            )
          }
        />
      );
    return (
      <ModelPicker
        presentation={presentation}
        value={model ?? null}
        spaceId={spaceId}
        allowDefault={false}
        defaultLabel={label}
        onChange={(id) => {
          if (id) setModel.mutate({ jobId, model: id }, { onError: failed("Couldn't switch the model") });
        }}
      />
    );
  };

  return {
    model: modelSlot,
    permission:
      harness && permissionMode
        ? (presentation) => (
            <JobPermissionControl
              space={space}
              spaceId={spaceId}
              jobId={jobId}
              harness={harness}
              value={permissionMode}
              canAct={canAct}
              ownJob={ownJob}
              presentation={presentation}
            />
          )
        : undefined,
    folder: workdir
      ? (presentation) => (
          <FolderChip value={{ base: workdir, sub: "" }} mounts={[]} presentation={presentation} />
        )
      : undefined,
    tools: (presentation) => (
      <ToolsMenu
        presentation={presentation}
        newJobHref={newJobHref}
        onCompact={
          capabilities.compaction && canAct
            ? () =>
                compact.mutate(
                  { jobId },
                  {
                    onSuccess: () => toast("Compacting the conversation"),
                    onError: failed("Couldn't compact the conversation"),
                  },
                )
            : undefined
        }
        compactBusy={compact.isPending}
      />
    ),
  };
}

/** Shared job mode control for the composer and the permission request panel. */
export function JobPermissionControl({
  space,
  spaceId,
  jobId,
  harness,
  value,
  canAct,
  ownJob,
  presentation = "field",
  inlineConfirmation = false,
}: {
  space?: Pick<Space, "role"> | undefined;
  spaceId: string;
  jobId: string;
  harness: HarnessInfo;
  value: string;
  canAct: boolean;
  ownJob: boolean;
  presentation?: "icon" | "field";
  inlineConfirmation?: boolean;
}) {
  const permission = useJobPermission({ space, spaceId, jobId, harness, canAct, ownJob });
  return (
    <PermissionControl
      modes={harness.permissionModes}
      value={value}
      presentation={presentation}
      inlineConfirmation={inlineConfirmation}
      confirmScope={`job:${jobId}`}
      {...permission}
    />
  );
}

/** What a job's permission control may do: change the mode (with a note when that waits for the next turn), or why not. */
export interface JobPermission {
  onChange?: ((mode: string) => void) | undefined;
  note?: string | undefined;
  locked?: string | undefined;
}

/**
 * The one rule for changing a job's permission mode, wherever the control is (the composer, the request panel, the
 * job's top bar): through `jobs.setPermissionMode` where the harness can and the person may (the job's owner or a
 * space admin); otherwise it says why. Who may is the server's rule; this only keeps the control honest.
 */
export function useJobPermission({
  space,
  spaceId,
  jobId,
  harness,
  canAct,
  ownJob,
}: {
  space?: Pick<Space, "role"> | undefined;
  spaceId: string;
  jobId: string;
  harness: HarnessInfo | undefined;
  canAct: boolean;
  ownJob: boolean;
}): JobPermission {
  const setMode = useToolMutation("jobs.setPermissionMode", { space: spaceId });
  const can = useCan(space);
  if (!harness) return {};
  const switchable = harness.capabilities.permissionSwitch;
  if (!switchable)
    return {
      locked: `${harness.label} can't change this in a running job. Start a new job to use another mode.`,
    };
  if (!canAct || !can("jobs.setPermissionMode") || !(ownJob || can("harnesses.setPermissionMode")))
    return {
      locked: "Only the person who started this job, or this space's admins, can change its permission mode.",
    };
  return {
    note: switchable === "next_turn" ? "Applies from the next turn." : undefined,
    onChange: (mode: string) =>
      setMode.mutate(
        { jobId, mode },
        {
          onSuccess: (r) => {
            if (r.applies === "next_turn") toast("The new permission mode applies from the next turn");
          },
          onError: (e) =>
            toast({ title: "Couldn't change the permission mode", body: e.message, tone: "error" }),
        },
      ),
  };
}
