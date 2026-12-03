import { CheckCircleIcon, MinusCircleIcon } from "@heroicons/react/24/outline";
import { keepPreviousData, useQueryClient } from "@tanstack/react-query";
import type { migrationTools } from "@turnpanel/api";
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useCan } from "../api/capabilities";
import { useTool, useToolMutation } from "../api/hooks";
import type { ToolInput } from "../api/tools";
import { Button, field } from "../design/button";
import { formatBytes } from "../design/format";
import {
  Callout,
  Check,
  ErrorBlock,
  FormDialog,
  Group,
  Labeled,
  Outcome,
  Select,
  SettingRow,
  SettingsList,
  SettingsSkeleton,
  Switch,
} from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { toast } from "../design/toast";
import {
  NoSandboxWarning,
  SpaceChoiceFields,
  type SpaceRuntime,
  useSpaceChoices,
} from "../spaces/NewSpaceDialog";
import { useSpace } from "../spaces/SpaceLayout";
import { spacePath } from "../spaces/sections";

type MigrationRow = migrationTools.MigrationRow;
type MigrationWarning = migrationTools.MigrationWarning;
type PlanInput = ToolInput<"space.migrate.plan">;

/** How long the options hold still before the plan is asked again. */
const REPLAN_MS = 400;

/** One list of the plan or the report: each row in plain words, the ones that don't apply said so. */
export function MigrationRows({ title, rows }: { title: string; rows: readonly MigrationRow[] }) {
  if (rows.length === 0) return null;
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <h3 className="text-ui font-semibold text-ink">{title}</h3>
      <ul className="flex flex-col gap-1 rounded-md bg-well p-1">
        {rows.map((r) => (
          <li key={r.id} className="flex items-start gap-3 rounded-sm px-3 py-2">
            {r.applies ? (
              <CheckCircleIcon aria-hidden="true" className="mt-px size-5 shrink-0 text-ink-muted" />
            ) : (
              <MinusCircleIcon aria-hidden="true" className="mt-px size-5 shrink-0 text-ink-subtle" />
            )}
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className={`text-ui font-medium ${r.applies ? "text-ink" : "text-ink-muted"}`}>
                {r.label}
                {r.applies ? null : <span className="font-normal text-ink-subtle">, doesn't apply</span>}
              </span>
              <span className="text-micro text-ink-subtle [overflow-wrap:anywhere]">{r.detail}</span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The warnings of a plan or a report, each ready to read. */
export function MigrationWarnings({ warnings }: { warnings: readonly (MigrationWarning | string)[] }) {
  if (warnings.length === 0) return null;
  return (
    <Callout tone="warning" title="Needs your attention">
      <ul className="flex list-disc flex-col gap-1 pl-5">
        {warnings.map((w) => {
          const text = typeof w === "string" ? w : w.text;
          return <li key={text}>{text}</li>;
        })}
      </ul>
    </Callout>
  );
}

/** A number field for one resource; blank leaves it to the server's default. */
function ResourceField({
  label,
  value,
  onChange,
  error,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  error: string | null;
}) {
  return (
    <Labeled label={label} error={error}>
      <input
        type="number"
        inputMode="numeric"
        min={1}
        className={field}
        value={value}
        placeholder="Default"
        aria-invalid={error ? true : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
    </Labeled>
  );
}

const wholeError = (v: string, max = Number.MAX_SAFE_INTEGER): string | null => {
  if (!v.trim()) return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= max ? null : `Use a whole number from 1 to ${max}.`;
};

/** The node a sandbox can be made on: online, still in the organization, and able to run that kind. */
const canHost = (
  node: { removedAt: string | null; online: boolean; capabilities: { vm: boolean; container: boolean } },
  runtime: SpaceRuntime,
) =>
  !node.removedAt &&
  node.online &&
  (runtime === "vm" ? node.capabilities.vm : runtime === "container" ? node.capabilities.container : true);

const STEP_TITLES = ["The new space", "What to bring", "Review"] as const;

/**
 * "Migrate to a new space" (space-migration.md section 7): the new space as the New space dialog makes one, what to
 * bring, then the plan to confirm. The plan is asked for on entering the second step and again, after a pause, each
 * time an option changes, since homes, organization secrets and sizes are only known from it.
 */
export function MigrateDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const space = useSpace();
  const can = useCan(space);
  const client = useQueryClient();
  const navigate = useNavigate();
  const choices = useSpaceChoices(open);
  const { runtime } = choices;
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const regular = space.kind === "regular";
  const [nodeId, setNodeId] = useState(space.homeNodeId);
  const [vcpus, setVcpus] = useState(regular ? String(space.resources.vcpus) : "");
  const [memory, setMemory] = useState(regular ? String(Math.round(space.resources.memoryMiB / 1024)) : "");
  const [disk, setDisk] = useState(regular ? String(space.resources.diskGiB) : "");
  const [work, setWork] = useState(true);
  // Null until the person changes one: the plan's own choice (every member's home, every secret) stands.
  const [homes, setHomes] = useState<string[] | null>(null);
  const [secrets, setSecrets] = useState<string[] | null>(null);
  const [leaveOutRebuildable, setLeaveOut] = useState(true);
  const [handOver, setHandOver] = useState(false);

  const nodes = useTool("nodes.list", {}, { enabled: open && can("nodes.list"), retry: false });
  const candidates = (nodes.data?.items ?? []).filter((n) => canHost(n, runtime));
  const sandboxed = runtime !== "host";
  const chosenNode = sandboxed && candidates.some((n) => n.id === nodeId) ? nodeId : undefined;
  const errors = {
    vcpus: sandboxed ? wholeError(vcpus, 64) : null,
    memory: sandboxed ? wholeError(memory) : null,
    disk: runtime === "vm" ? wholeError(disk) : null,
  };

  const input = useMemo<PlanInput>(() => {
    const resources = sandboxed
      ? {
          ...(vcpus.trim() ? { vcpus: Number(vcpus) } : {}),
          ...(memory.trim() ? { memoryMiB: Number(memory) * 1024 } : {}),
          // A container's disk isn't enforced (space-runtime.md section 9.1), so it has no size to ask for.
          ...(runtime === "vm" && disk.trim() ? { diskGiB: Number(disk) } : {}),
        }
      : {};
    return {
      target: {
        name: choices.name.trim(),
        ...(choices.icon ? { icon: choices.icon } : {}),
        runtime,
        ...(chosenNode ? { nodeId: chosenNode } : {}),
        ...(Object.keys(resources).length > 0 ? { resources } : {}),
      },
      options: {
        work,
        leaveOutRebuildable,
        handOver,
        stopRunningJobs: false,
        ...(homes ? { homes } : {}),
        ...(secrets ? { organizationSecrets: secrets } : {}),
      },
    };
  }, [
    choices.name,
    choices.icon,
    runtime,
    chosenNode,
    sandboxed,
    vcpus,
    memory,
    disk,
    work,
    leaveOutRebuildable,
    handOver,
    homes,
    secrets,
  ]);

  // What the plan was last asked for: at once on entering step 2, then after the options hold still.
  const [asked, setAsked] = useState<PlanInput>(input);
  useEffect(() => {
    if (step === 1) return;
    const t = setTimeout(() => setAsked(input), REPLAN_MS);
    return () => clearTimeout(t);
  }, [input, step]);
  const plan = useTool("space.migrate.plan", asked, {
    space: space.id,
    enabled: open && step > 1,
    retry: false,
    staleTime: 0,
    placeholderData: keepPreviousData,
  });
  const current = plan.data && !plan.isPlaceholderData && asked === input ? plan.data : undefined;

  const reset = () => {
    choices.reset();
    setStep(1);
    setNodeId(space.homeNodeId);
    setVcpus(regular ? String(space.resources.vcpus) : "");
    setMemory(regular ? String(Math.round(space.resources.memoryMiB / 1024)) : "");
    setDisk(regular ? String(space.resources.diskGiB) : "");
    setWork(true);
    setHomes(null);
    setSecrets(null);
    setLeaveOut(true);
    setHandOver(false);
  };
  const migrate = useToolMutation("space.migrate", {
    space: space.id,
    // The new space is recorded before the answer, so the list is re-read whatever it is.
    onSettled: () => void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] }),
    onSuccess: (r) => {
      const name = input.target.name;
      onOpenChange(false);
      reset();
      migrate.reset();
      if (r.spaceId) navigate(spacePath(r.spaceId));
      else toast({ title: `Migrating to ${name}`, body: `${name} shows in the rail once it is made.` });
    },
  });
  const runningJobs =
    migrate.error?.code === "conflict" && typeof migrate.error.details?.runningJobs === "number"
      ? migrate.error
      : null;
  const send = (stopRunningJobs: boolean) =>
    migrate.mutate({
      target: { ...input.target, ...(runtime === "host" ? { hostRisksAccepted: true } : {}) },
      options: { ...input.options, stopRunningJobs },
    });

  const step1Blocked =
    !choices.name.trim() || Boolean(choices.noSpace) || Object.values(errors).some(Boolean);
  const migrateBlocked =
    migrate.isPending || !current || !current.bytes.fits || (runtime === "host" && !choices.understood);

  const toggle = (list: string[], id: string, on: boolean) =>
    on ? [...new Set([...list, id])] : list.filter((x) => x !== id);
  const homesNow = (current ?? plan.data)?.homes ?? [];
  const secretsNow = (current ?? plan.data)?.organizationSecrets ?? [];
  const homeOn = (id: string) =>
    homes ? homes.includes(id) : (homesNow.find((h) => h.personId === id)?.included ?? true);
  const secretOn = (id: string) =>
    secrets ? secrets.includes(id) : (secretsNow.find((s) => s.id === id)?.included ?? true);

  return (
    <FormDialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) {
          migrate.reset();
          reset();
        }
      }}
      title="Migrate to a new space"
      wide
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (step === 1 && !step1Blocked) {
            setAsked(input);
            setStep(2);
          } else if (step === 2) setStep(3);
          else if (step === 3 && !migrateBlocked) send(false);
        }}
      >
        <p className="text-ui text-ink-muted">
          Step {step} of 3: {STEP_TITLES[step - 1]}
        </p>

        {step === 1 ? (
          <>
            <SpaceChoiceFields
              choices={choices}
              iconId="migrate-space-icon"
              warning={false}
              resources={false}
            />
            {sandboxed && candidates.length > 1 ? (
              <Labeled label="Node" hint="The machine the new space runs on.">
                <Select
                  label="Node"
                  value={chosenNode ?? ""}
                  onValueChange={setNodeId}
                  placeholder="The default node"
                  options={candidates.map((n) => ({ value: n.id, label: n.name }))}
                />
              </Labeled>
            ) : null}
            {sandboxed ? (
              <fieldset className="m-0 flex flex-col gap-3 border-0 p-0">
                <legend className="mb-3 text-ui font-medium text-ink-muted">Resources</legend>
                <div className="grid gap-3 sm:grid-cols-3">
                  <ResourceField label="vCPUs" value={vcpus} onChange={setVcpus} error={errors.vcpus} />
                  <ResourceField
                    label="Memory (GiB)"
                    value={memory}
                    onChange={setMemory}
                    error={errors.memory}
                  />
                  {runtime === "vm" ? (
                    <ResourceField label="Disk (GiB)" value={disk} onChange={setDisk} error={errors.disk} />
                  ) : null}
                </div>
              </fieldset>
            ) : null}
          </>
        ) : null}

        {step === 2 ? (
          <>
            <SettingsList label="What to bring">
              <SettingRow label="Shared work" hint="Everything in /work.">
                <Switch label="Shared work" checked={work} onCheckedChange={setWork} />
              </SettingRow>
              {homesNow.map((h) => (
                <SettingRow key={h.personId} label={`${h.name}'s home`} hint={formatBytes(h.bytes)}>
                  <Switch
                    label={`${h.name}'s home`}
                    checked={homeOn(h.personId)}
                    onCheckedChange={(on) =>
                      setHomes(
                        toggle(
                          homes ?? homesNow.filter((x) => x.included).map((x) => x.personId),
                          h.personId,
                          on,
                        ),
                      )
                    }
                  />
                </SettingRow>
              ))}
              <SettingRow
                label="Leave out folders that can be rebuilt"
                hint={
                  plan.data
                    ? `node_modules, virtual environments and build output. Saves ${formatBytes(plan.data.bytes.rebuildable)}.`
                    : "node_modules, virtual environments and build output."
                }
              >
                <Switch
                  label="Leave out folders that can be rebuilt"
                  checked={leaveOutRebuildable}
                  onCheckedChange={setLeaveOut}
                />
              </SettingRow>
              <SettingRow
                label="Hand over automations and integrations when done"
                hint={`Turns them off in ${space.name} and on in the new space. Otherwise the new space's stay off until you turn them on.`}
              >
                <Switch
                  label="Hand over automations and integrations when done"
                  checked={handOver}
                  onCheckedChange={setHandOver}
                />
              </SettingRow>
            </SettingsList>
            {plan.isPending ? <SettingsSkeleton label="Working out the plan" rows={2} /> : null}
            {secretsNow.length > 0 ? (
              <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
                <legend className="mb-2 text-ui font-medium text-ink-muted">
                  Organization secrets to make available
                </legend>
                {secretsNow.map((s) => (
                  <Check
                    key={s.id}
                    label={s.name}
                    checked={secretOn(s.id)}
                    onCheckedChange={(on) =>
                      setSecrets(
                        toggle(secrets ?? secretsNow.filter((x) => x.included).map((x) => x.id), s.id, on),
                      )
                    }
                  />
                ))}
              </fieldset>
            ) : null}
            {plan.isError ? <ErrorBlock error={plan.error} onRetry={() => void plan.refetch()} /> : null}
          </>
        ) : null}

        {step === 3 ? (
          <Review
            plan={current}
            loading={!current && !plan.isError}
            sourceName={space.name}
            host={runtime === "host"}
            understood={choices.understood}
            onUnderstoodChange={choices.setUnderstood}
          />
        ) : null}
        {step === 3 && plan.isError ? (
          <ErrorBlock error={plan.error} onRetry={() => void plan.refetch()} />
        ) : null}

        {step === 3 && runningJobs ? (
          <Callout tone="warning" role="alert" title="Jobs are running">
            <div className="flex flex-col items-start gap-2">
              <p>
                {runningJobs.message} Wait for them to finish, or stop them now: they become interrupted, and
                you can continue each in {space.name} later.
              </p>
              <Button variant="danger" size="sm" disabled={migrate.isPending} onClick={() => send(true)}>
                Stop running jobs and migrate
              </Button>
            </div>
          </Callout>
        ) : (
          <Outcome error={step === 3 ? migrate.error : null} />
        )}

        <div className="flex flex-wrap justify-end gap-2">
          {step === 1 ? (
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
          ) : (
            <Button
              variant="ghost"
              onClick={() => {
                migrate.reset();
                setStep(step === 3 ? 2 : 1);
              }}
            >
              Back
            </Button>
          )}
          {step < 3 ? (
            <Button type="submit" variant="primary" disabled={step === 1 && step1Blocked}>
              Next
            </Button>
          ) : (
            <Button
              type="submit"
              variant={runtime === "host" ? "danger" : "primary"}
              disabled={migrateBlocked}
            >
              {migrate.isPending ? "Starting the migration" : "Migrate"}
            </Button>
          )}
        </div>
      </form>
    </FormDialog>
  );
}

function Review({
  plan,
  loading,
  sourceName,
  host,
  understood,
  onUnderstoodChange,
}: {
  plan: migrationTools.MigrationPlan | undefined;
  loading: boolean;
  sourceName: string;
  host: boolean;
  understood: boolean;
  onUnderstoodChange: (understood: boolean) => void;
}) {
  const tooSmall = plan?.warnings.find((w) => w.kind === "too_small");
  // The server's own line for a member left out wins; the names are listed only when it has none.
  const notMembers =
    plan && plan.notMembers.length > 0 && !plan.warnings.some((w) => w.kind === "not_member")
      ? [
          `Not members of ${plan.target.name}, since a local space takes organization admins only: ${plan.notMembers.map((p) => p.name).join(", ")}.`,
        ]
      : [];
  return (
    <div className="flex flex-col gap-4">
      {host ? (
        <NoSandboxWarning understood={understood} onUnderstoodChange={onUnderstoodChange}>
          Files from the old space, scripts and git hooks included, will run on this computer with no sandbox.
        </NoSandboxWarning>
      ) : null}
      {loading ? <SettingsSkeleton label="Working out the plan" rows={4} /> : null}
      {loading || !plan ? null : (
        <>
          <MigrationRows title="Comes along" rows={plan.comesAlong} />
          <MigrationRows title="Stays behind" rows={plan.staysBehind} />
          <MigrationWarnings
            warnings={[...plan.warnings.filter((w) => w.kind !== "too_small"), ...notMembers]}
          />
          {plan.bytes.fits ? null : (
            <Callout tone="danger" role="alert" title={`${plan.target.name} is too small`}>
              {tooSmall?.text ??
                `There is ${formatBytes(plan.bytes.copy)} to copy and ${
                  plan.bytes.available === null
                    ? "the room it has isn't known"
                    : `only ${formatBytes(plan.bytes.available)} of room`
                }. Leave something out, or give it a larger disk.`}
            </Callout>
          )}
        </>
      )}
      <p className="text-ui text-ink-muted">
        {sourceName} pauses while its files are copied. Its jobs, their history and browser sign-ins stay in{" "}
        {sourceName}. {sourceName} isn't changed or archived.
      </p>
    </div>
  );
}

/** Space settings, Migrate (screens.md section 5): what a migration is, and the dialog that starts one. */
export function MigrateSettings() {
  const space = useSpace();
  const settings = useTool("space.settings.get", {}, { space: space.id });
  const [open, setOpen] = useState(false);
  const to = settings.data?.migratedTo;
  return (
    <Group
      title="Migrate to a new space"
      note={`A migration makes a new space where you choose, in a VM, a container or on this computer, and copies ${space.name}'s files, settings, members and secrets into it. ${space.name} itself isn't changed: archive it once the new space is right.`}
    >
      <SettingsList label="Migrate">
        {to ? (
          <SettingRow label={`Migrated to ${to.name}`}>
            <Link to={spacePath(to.spaceId)} className={`${buttonLinkClass("neutral", "sm")} !bg-sheet`}>
              Open {to.name}
            </Link>
          </SettingRow>
        ) : null}
        <SettingRow label="Migrate to a new space" hint="Choose the new space, what to bring, then review.">
          <Button variant="neutral" className="!bg-sheet" onClick={() => setOpen(true)}>
            Migrate
          </Button>
        </SettingRow>
      </SettingsList>
      <MigrateDialog open={open} onOpenChange={setOpen} />
    </Group>
  );
}
