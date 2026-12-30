import { ExclamationTriangleIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useNavigate } from "react-router";
import { useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { Button, field } from "../design/button";
import { IconField } from "../design/IconField";
import { Check, FormDialog, Labeled, Outcome, RadioGroup } from "../design/kit";
import { ResourceChoiceFields, useResourceChoice } from "./resources";
import { spacePath } from "./sections";
export type SpaceRuntime = "vm" | "container" | "host";
const RUNTIMES: Record<
  SpaceRuntime,
  {
    value: SpaceRuntime;
    label: string;
    hint: string;
  }
> = {
  container: {
    value: "container",
    label: "Container",
    hint: "A light sandbox that starts at once. It shares the Linux kernel of the node it runs on. Right for most spaces.",
  },
  host: {
    value: "host",
    label: "Computer",
    hint: "Runs on this computer with no sandbox, for work you would run yourself.",
  },
  vm: {
    value: "vm",
    label: "VM",
    hint: "Its own virtual machine and kernel, the strongest wall. Slower to start and reserves memory.",
  },
};

/**
 * The sandboxes this machine can make, the one a new space gets first: a container, then a VM (space-runtime.md
 * section 9.1). Unknown means both are offered, and the server decides when the person leaves the default.
 */
export function sandboxes(machine: ToolOutput<"machine.get"> | undefined): ("vm" | "container")[] {
  if (!machine) return ["container", "vm"];
  if (machine.containerNode) return ["container"];
  const out: ("vm" | "container")[] = [];
  if (machine.containers?.available) out.push("container");
  if (machine.vms.available) out.push("vm");
  return out;
}

/** Placement details for the sandbox choice. */
export function containerUnavailable(machine: ToolOutput<"machine.get"> | undefined): string | null {
  if (machine?.containerNode) return "New containers run on the paired Linux node.";
  const can = sandboxes(machine);
  if (!machine || can.includes("container") || !can.includes("vm")) return null;
  return `Containers aren't available here, so this space gets its own VM. ${machine.containers?.reason ?? ""}`.trim();
}

/** Why this machine can't make a sandbox, in words that need no knowledge of virtual machines; null when it can. */
export function sandboxUnavailable(machine: ToolOutput<"machine.get"> | undefined): string | null {
  const vms = machine?.vms;
  if (!machine || !vms || sandboxes(machine).length > 0) return null;
  if (machine.platform === "win32") return "Sandboxes aren't available on Windows yet.";
  if (machine.platform === "darwin" && machine.arch !== "arm64")
    return "Sandboxes need a Mac with Apple silicon, and this one is an Intel Mac.";
  // On a Linux server a container would do too, so say why neither can run.
  const containers =
    machine.platform === "linux" && machine.containers?.reason
      ? ` Containers can't run either: ${machine.containers.reason}`
      : "";
  return `Sandboxes aren't available on this computer. ${vms.reason ?? ""}${containers}`.trim();
}

/**
 * Whether a new space may run on this computer with no sandbox. Not where the deployment closes the host
 * (`machine.get` `hostAccess` false, such as TurnPanel Cloud): every space there runs in a sandbox.
 */
export const hostAllowed = (machine: ToolOutput<"machine.get"> | undefined): boolean =>
  machine?.hostAccess !== false;

/**
 * Why no space at all can be made here: the machine has no sandbox and the deployment closes the host. Null when one
 * can.
 */
export function noSpaceHere(machine: ToolOutput<"machine.get"> | undefined): string | null {
  const unavailable = sandboxUnavailable(machine);
  if (!unavailable || hostAllowed(machine)) return null;
  return `${unavailable} Spaces here run only in a sandbox, so none can be made until one is available.`;
}

/** The runtime a choice comes to on this machine: what was chosen when it can run it, else the first sandbox it has. */
export function effectiveRuntime(
  chosen: SpaceRuntime,
  machine: ToolOutput<"machine.get"> | undefined,
): SpaceRuntime {
  const can = sandboxes(machine);
  const host = hostAllowed(machine);
  if ((chosen === "host" && host) || (chosen !== "host" && can.includes(chosen))) return chosen;
  return can[0] ?? (host ? "host" : "container");
}
export const HOST_UNDERSTOOD =
  "I understand jobs here can read and change anything this computer's user account can";

/**
 * The warning a local space carries before it is made, styled as an error, with the confirmation that
 * `hostRisksAccepted` carries to the server. `children` adds what a particular dialog needs said too.
 */
export function NoSandboxWarning({
  understood,
  onUnderstoodChange,
  children,
}: {
  understood: boolean;
  onUnderstoodChange: (understood: boolean) => void;
  children?: ReactNode;
}) {
  return (
    <div
      role="alert"
      className="flex flex-col gap-3 rounded-md bg-[color-mix(in_oklab,var(--color-error)_14%,var(--color-sheet))] px-4 py-3 text-ui text-error-ink"
    >
      <p className="flex items-center gap-2 font-semibold">
        <ExclamationTriangleIcon aria-hidden="true" className="size-5 shrink-0" />
        No sandbox
      </p>
      <p className="text-ink">
        A local space runs directly on this computer, as its user account. Its jobs, apps and automations can
        read and change your files, other spaces' data and TurnPanel's own files, and reach anything on the
        network this computer can. Nothing here limits them. Use it only for work you would run yourself.
      </p>
      {children ? <p className="text-ink">{children}</p> : null}
      <Check label={HOST_UNDERSTOOD} checked={understood} onCheckedChange={onUnderstoodChange} />
    </div>
  );
}

/**
 * Where a new space runs (space-runtime.md, decided 2026-11-03): the first sandbox the machine has (a container,
 * else a VM) and this computer are the two choices on show; a VM beside a container waits behind a closed "More
 * options". Choosing the computer shows what that means and asks for an explicit confirmation; `understood`
 * carries it to the server. Where the deployment closes the host (`host` false) the computer is no choice: the
 * sandboxes are offered side by side, and with only one there is nothing to choose, so nothing shows.
 */
export function SpaceRuntimeChoice({
  runtime,
  onRuntimeChange,
  understood,
  onUnderstoodChange,
  vmUnavailable,
  available = ["container", "vm"],
  note,
  warning = true,
  host = true,
}: {
  runtime: SpaceRuntime;
  onRuntimeChange: (runtime: SpaceRuntime) => void;
  understood: boolean;
  onUnderstoodChange: (understood: boolean) => void;
  /**
   * Why no sandbox can be made on this machine, when none can. There is then no choice to offer (decided
   * 2026-10-30: a sandbox option that can't be picked only confused people): the space runs on this computer, and
   * the warning and its confirmation below are all that shows.
   */
  vmUnavailable?: string | null;
  /** The sandboxes on offer besides this computer, from `sandboxes()`, the default first. */
  available?: ("vm" | "container")[];
  /** A short line under the choice, such as why there is no container (`containerUnavailable()`). */
  note?: string | null;
  /** False where the deployment closes the host (`hostAllowed()`): "Computer" isn't offered. */
  host?: boolean;
  /** False where the dialog shows the warning and its confirmation later itself (a migration's review). */
  warning?: boolean;
}) {
  const [first, ...more] = available;
  const main = [...(first ? [RUNTIMES[first]] : []), RUNTIMES.host];
  const advanced = more.map((a) => RUNTIMES[a]);
  const inAdvanced = advanced.some((o) => o.value === runtime);
  const [open, setOpen] = useState(false);
  if (!host) {
    if (available.length < 2 && !note) return null;
    return (
      <div className="flex flex-col gap-3">
        {available.length > 1 ? (
          <>
            <p className="text-ui font-medium text-ink-muted">Where it runs</p>
            <RadioGroup
              label="Where it runs"
              value={runtime}
              onValueChange={onRuntimeChange}
              options={available.map((a) => RUNTIMES[a])}
            />
          </>
        ) : null}
        {note ? <p className="text-ui text-ink-muted">{note}</p> : null}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {vmUnavailable ? null : (
        <>
          <p className="text-ui font-medium text-ink-muted">Where it runs</p>
          <RadioGroup label="Where it runs" value={runtime} onValueChange={onRuntimeChange} options={main} />
          {note ? <p className="text-ui text-ink-muted">{note}</p> : null}
          {advanced.length > 0 ? (
            <details
              className="flex flex-col gap-2"
              open={open || inAdvanced}
              onToggle={(e) => setOpen(e.currentTarget.open)}
            >
              <summary className="w-fit cursor-pointer rounded-xs text-ui font-medium text-ink-muted hover:text-ink">
                More options
              </summary>
              <RadioGroup
                label="More places it can run"
                value={runtime}
                onValueChange={onRuntimeChange}
                options={advanced}
                className="mt-2"
              />
            </details>
          ) : null}
        </>
      )}
      {runtime === "host" && warning ? (
        <NoSandboxWarning understood={understood} onUnderstoodChange={onUnderstoodChange} />
      ) : null}
    </div>
  );
}

/**
 * What a new space is made with, by the New space dialog and a migration's first step (space-migration.md
 * section 2): its name, icon and where it runs, with the machine's rules for which sandboxes are on offer.
 */
export function useSpaceChoices(enabled: boolean) {
  const [name, setName] = useState("");
  const [icon, setIcon] = useState("");
  // Null until the person picks: the default, a container where the machine can run one (space-runtime.md 9.1).
  const [chosen, setRuntime] = useState<SpaceRuntime | null>(null);
  const [understood, setUnderstood] = useState(false);
  // Only organization admins may read the machine; for anyone else nothing is known, and the server decides.
  const machine = useTool(
    "machine.get",
    {},
    {
      enabled,
      retry: false,
    },
  );
  const runtime = effectiveRuntime(chosen ?? "container", machine.data);
  const resources = useResourceChoice(enabled, runtime);
  return {
    name,
    setName,
    icon,
    setIcon,
    runtime,
    /** What `spaces.create` is given: nothing while the machine is unknown and the default stands. */
    runtimeInput: machine.data || chosen ? runtime : undefined,
    setRuntime: (r: SpaceRuntime) => {
      setRuntime(r);
      if (r !== "host") setUnderstood(false);
    },
    understood,
    setUnderstood,
    machine: machine.data,
    /** The machine is still being read: where it runs waits for it, so a choice it can't offer never flashes up. */
    reading: enabled && machine.isPending,
    unavailable: sandboxUnavailable(machine.data),
    /** Whether "Computer" (a local space) is a choice here (`hostAllowed()`). */
    host: hostAllowed(machine.data),
    /** Why no space can be made here at all, which keeps Create off; null when one can. */
    noSpace: noSpaceHere(machine.data),
    /** The size a sandboxed space is made with (space-runtime.md section 4); a local space has none. */
    resources,
    reset: () => {
      setName("");
      setIcon("");
      setRuntime(null);
      setUnderstood(false);
      resources.reset();
    },
  };
}
export type SpaceChoices = ReturnType<typeof useSpaceChoices>;

/** The fields for `useSpaceChoices`: name, icon (optional), where it runs and, for a sandbox, its resources. */
export function SpaceChoiceFields({
  choices,
  iconId,
  warning = true,
  resources = true,
}: {
  choices: SpaceChoices;
  /** The icon field's id, unique on the page. */
  iconId: string;
  warning?: boolean;
  /** False where the space keeps another's resources (a migration). */
  resources?: boolean;
}) {
  return (
    <>
      <Labeled label="Name">
        <input
          className={field}
          value={choices.name}
          onChange={(e) => choices.setName(e.target.value)}
          required
          maxLength={80}
          placeholder="Marketing"
        />
      </Labeled>
      <div className="flex flex-col gap-2">
        <label htmlFor={iconId} className="text-ui font-medium text-ink-muted">
          Icon (optional)
        </label>
        <IconField id={iconId} value={choices.icon} onChange={choices.setIcon} placeholder="M" />
      </div>
      {choices.noSpace ? (
        <p role="alert" className="text-ui text-error-ink">
          {choices.noSpace}
        </p>
      ) : choices.unavailable ? (
        <p className="text-ui text-ink-muted">{choices.unavailable} This space runs on this computer.</p>
      ) : null}
      {choices.reading ? null : (
        <SpaceRuntimeChoice
          runtime={choices.runtime}
          onRuntimeChange={choices.setRuntime}
          understood={choices.understood}
          onUnderstoodChange={choices.setUnderstood}
          vmUnavailable={choices.unavailable}
          available={sandboxes(choices.machine)}
          note={containerUnavailable(choices.machine)}
          warning={warning}
          host={choices.host}
        />
      )}
      {resources && choices.runtime !== "host" ? (
        <ResourceChoiceFields choice={choices.resources} sandbox={choices.runtime} />
      ) : null}
    </>
  );
}

/** "New space" from the rail, the panel and the palette (screens.md section 1): name, icon and where it runs. */
export function NewSpaceDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const choices = useSpaceChoices(open);
  const { name, icon, runtime, runtimeInput, understood, reset } = choices;
  const create = useToolMutation("spaces.create", {
    // The server records the space before it starts it, so the list is re-read whatever the answer.
    onSettled: () =>
      void client.invalidateQueries({
        queryKey: ["tool", "spaces.list"],
      }),
    onSuccess: (space) => {
      onOpenChange(false);
      reset();
      navigate(spacePath(space.id));
    },
  });
  const blocked =
    !name.trim() ||
    Boolean(choices.noSpace) ||
    (runtime === "host" && !understood) ||
    (runtime !== "host" && choices.resources.check.errors.length > 0);
  return (
    <FormDialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) {
          create.reset();
          reset();
        }
      }}
      title="New space"
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (blocked) return;
          create.mutate({
            name: name.trim(),
            ...(icon
              ? {
                  icon,
                }
              : {}),
            ...(runtimeInput
              ? {
                  runtime: runtimeInput,
                }
              : {}),
            ...(runtime === "host"
              ? {
                  hostRisksAccepted: true,
                }
              : choices.resources.input),
          });
        }}
      >
        <SpaceChoiceFields choices={choices} iconId="new-space-icon" />
        <Outcome error={create.error} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" type="button" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant={runtime === "host" ? "danger" : "primary"}
            disabled={create.isPending || blocked}
          >
            {create.isPending
              ? "Creating the space"
              : runtime === "host"
                ? "Create local space"
                : "Create space"}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}
