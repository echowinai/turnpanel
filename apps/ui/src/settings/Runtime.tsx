import { useQueryClient } from "@tanstack/react-query";
import { envTools, runsOnHost } from "@turnpanel/api";
import { useState } from "react";
import { Link } from "react-router";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { Button, field } from "../design/button";
import { formatBytes, formatMiB, pluralise } from "../design/format";
import {
  Callout,
  Chip,
  ConfirmDialog,
  Group,
  Labeled,
  ListRow,
  Loaded,
  Meter,
  Outcome,
  Select,
  SettingRow,
  SettingsList,
  SettingsSkeleton,
  Switch,
} from "../design/kit";
import { StatusDot } from "../design/status-dot";
import { behindBy, compareVersions, imageBehind } from "../spaces/image";
import { capacityLine, checkSize, SizeNotes } from "../spaces/resources";
import { useSpace } from "../spaces/SpaceLayout";
import { spacePath } from "../spaces/sections";
import { statusWord } from "../spaces/status";
import { restartWords, useRunningJobs, useVmControls } from "../spaces/vm";
import { SwitchToContainer } from "./SwitchToContainer";
import { useRuntimeLive } from "./useRuntimeLive";

/** How many of this space's jobs a restart would cut off. */
const whole = (v: string, max: number, min = 1): string | null => {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max
    ? null
    : min === max
      ? `This can't change here. It stays at ${max}.`
      : `Use a whole number from ${min} to ${max}.`;
};

/** What this machine can give a space, for the sliders' limits. Only workspace admins can read it. */
function useMachine() {
  const space = useSpace();
  const can = useCan(space);
  return useTool("machine.get", {}, { enabled: can("machine.get") }).data;
}

/** A slider and a number box for one whole-number setting; the slider's ends are the limits. */
function Dial({
  label,
  unit,
  value,
  min,
  max,
  error,
  readOnly,
  onChange,
}: {
  label: string;
  unit: string;
  value: string;
  min: number;
  max: number;
  error: string | null;
  readOnly: boolean;
  onChange: (v: string) => void;
}) {
  const n = Number(value);
  const shown = Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
  return (
    <Labeled
      label={`${label} (${unit})`}
      error={error}
      hint={min < max ? `${min} to ${max}` : `Fixed at ${max}`}
    >
      <input
        type="number"
        min={min}
        max={max}
        inputMode="numeric"
        className={field}
        value={value}
        readOnly={readOnly}
        aria-invalid={error ? true : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
      <input
        type="range"
        aria-label={`${label} slider`}
        min={min}
        max={max}
        step={1}
        value={shown}
        disabled={readOnly || min >= max}
        onChange={(e) => onChange(e.target.value)}
        className="h-5 w-full accent-[var(--color-splash)] disabled:opacity-50"
      />
    </Labeled>
  );
}

/**
 * "CPU 2 → 4, memory 2 → 8 GB.", naming only what changes. A container that is uncapped (`capped: false`) or capped
 * again says that instead of its CPU and memory.
 */
export function resourceChange(
  from: { vcpus: number; memoryMiB: number; diskGiB: number; capped?: boolean },
  to: { vcpus: number; memoryMiB: number; diskGiB: number; capped?: boolean },
): string {
  const wasCapped = from.capped !== false;
  const isCapped = to.capped !== false;
  const size = [
    wasCapped && isCapped && from.vcpus !== to.vcpus ? `CPU ${from.vcpus} → ${to.vcpus}` : null,
    wasCapped && isCapped && from.memoryMiB !== to.memoryMiB
      ? `memory ${Math.round(from.memoryMiB / 1024)} → ${Math.round(to.memoryMiB / 1024)} GB`
      : null,
  ];
  const parts = [
    ...(wasCapped && !isCapped
      ? ["CPU and memory uncapped"]
      : !wasCapped && isCapped
        ? [`CPU and memory capped at ${to.vcpus} CPU and ${Math.round(to.memoryMiB / 1024)} GB`]
        : size),
    from.diskGiB !== to.diskGiB ? `disk ${from.diskGiB} → ${to.diskGiB} GB` : null,
  ].filter(Boolean);
  if (parts.length === 0) return "";
  const text = parts.join(", ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

/** In place of a dial while a container is uncapped: what it may use instead of a number. */
function Uncapped({ label }: { label: string }) {
  return (
    <Labeled label={label} hint="Not capped">
      <p className="flex h-9 items-center text-ui text-ink">All of this computer's</p>
    </Labeled>
  );
}

function Resources() {
  const space = useSpace();
  const client = useQueryClient();
  const can = useCan(space);
  const running = useRunningJobs(space.id);
  const set = useToolMutation("space.resources.set", {
    space: space.id,
    onSuccess: () => void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] }),
  });
  const machine = useMachine();
  // What the node can give, beside its other spaces (space-runtime.md section 4); any member may read it.
  const cap = useTool(
    "spaces.capacity",
    { nodeId: space.homeNodeId, spaceId: space.id },
    { retry: false },
  ).data;
  const [vcpus, setVcpus] = useState(String(space.resources.vcpus));
  const [mem, setMem] = useState(String(Math.round(space.resources.memoryMiB / 1024)));
  const [disk, setDisk] = useState(String(space.resources.diskGiB));
  // null until the person flips the switch; until then it shows what the space has.
  const [gpuChoice, setGpuChoice] = useState<boolean | null>(null);
  // A container may leave its CPU and memory uncapped, all of the machine's (space-runtime.md section 4).
  const container = space.sandbox === "container";
  const hasCap = space.resources.capped !== false;
  const [capChoice, setCapChoice] = useState<boolean | null>(null);
  const capped = !container || (capChoice ?? hasCap);
  const [confirm, setConfirm] = useState(false);
  const live = useRuntimeLive(space.id);
  const stopped = (live.status ?? space.status) === "stopped";
  const mayEdit = can("space.resources.set");
  // Only workspace admins read the machine, and only they may change the GPU (space-runtime.md section 4).
  const nodeGpu = machine?.vms.gpu === true;
  // On by default where the computer can give it; the space's own choice wins.
  const hasGpu = space.resources.gpu ?? nodeGpu;
  const gpu = gpuChoice ?? hasGpu;
  // A container has no GPU (space-runtime.md section 9.1).
  const showGpu = space.sandbox !== "container" && (nodeGpu || space.resources.gpu === true);
  const mayEditGpu = mayEdit && machine !== undefined && (nodeGpu || gpu);
  const changed =
    (capped &&
      (Number(vcpus) !== space.resources.vcpus || Number(mem) * 1024 !== space.resources.memoryMiB)) ||
    capped !== hasCap ||
    Number(disk) !== space.resources.diskGiB ||
    gpu !== hasGpu;
  // The most one space may have here, never below what this one has already.
  const limits = {
    vcpus: Math.max(space.resources.vcpus, Math.min(64, cap?.limits?.vcpus ?? machine?.cpus ?? 64)),
    mem: Math.max(
      Math.round(space.resources.memoryMiB / 1024),
      cap?.limits
        ? Math.floor(cap.limits.memoryMiB / 1024)
        : machine
          ? Math.floor(machine.memory.totalMiB / 1024)
          : 4096,
    ),
    // A disk can grow but not shrink (space-runtime.md section 4), up to the disk it sits on.
    diskMin: space.resources.diskGiB,
    diskMax: Math.max(
      space.resources.diskGiB,
      cap?.limits?.diskGiB ?? space.resources.diskGiB + Math.floor(machine?.disk.freeGiB ?? 65536),
    ),
  };
  const errors = {
    vcpus: capped ? whole(vcpus, limits.vcpus) : null,
    mem: capped ? whole(mem, limits.mem) : null,
    disk: whole(disk, limits.diskMax, limits.diskMin),
  };
  const next = {
    vcpus: capped ? Number(vcpus) : space.resources.vcpus,
    memoryMiB: capped ? Number(mem) * 1024 : space.resources.memoryMiB,
    diskGiB: Number(disk),
  };
  // Capping an uncapped container checks the whole size it gets, as if it grew from nothing.
  const sized = checkSize(
    next,
    cap,
    hasCap ? space.resources : { ...space.resources, vcpus: 0, memoryMiB: 0 },
  );
  const invalid = Boolean(errors.vcpus || errors.mem || errors.disk || sized.errors.length > 0);
  const free = capacityLine(cap);
  const m = live.metrics;
  const readout = (text: string | null) => (
    <p className="truncate font-mono text-micro text-ink-subtle">{text ?? "No reading"}</p>
  );

  return (
    <Group
      title="Resources"
      note={
        container
          ? "Disk space is shared with other spaces on this node. Changing CPU or memory restarts a running space."
          : "Changes apply when the space starts. A running space restarts. The disk can grow but not shrink."
      }
    >
      {container ? (
        <SettingsList>
          <SettingRow
            label="Cap CPU and memory"
            hint="Off, the container can use all of this computer's CPU and memory as it needs them, sharing them with the other spaces. On, it is held to the CPU and memory below."
          >
            <Switch
              label="Cap CPU and memory"
              checked={capped}
              disabled={!mayEdit}
              onCheckedChange={setCapChoice}
            />
          </SettingRow>
        </SettingsList>
      ) : null}
      <div className="grid grid-cols-3 gap-3">
        <div className="flex flex-col gap-2">
          {capped ? (
            <Dial
              label="vCPUs"
              unit="cores"
              value={vcpus}
              min={1}
              max={limits.vcpus}
              error={errors.vcpus}
              readOnly={!mayEdit}
              onChange={setVcpus}
            />
          ) : (
            <Uncapped label="vCPUs" />
          )}
          <Meter label="CPU in use" value={m?.cpuPercent ?? 0} max={100} />
          {readout(m ? `${Math.round(m.cpuPercent)}% in use` : null)}
        </div>
        <div className="flex flex-col gap-2">
          {capped ? (
            <Dial
              label="Memory"
              unit="GiB"
              value={mem}
              min={1}
              max={limits.mem}
              error={errors.mem}
              readOnly={!mayEdit}
              onChange={setMem}
            />
          ) : (
            <Uncapped label="Memory" />
          )}
          <Meter
            label="Memory in use"
            value={m?.memoryUsedMiB ?? 0}
            max={m?.memoryTotalMiB ?? space.resources.memoryMiB}
          />
          {readout(m ? `${formatMiB(m.memoryUsedMiB)} of ${formatMiB(m.memoryTotalMiB)}` : null)}
        </div>
        <div className="flex flex-col gap-2">
          {container ? (
            <>
              <span className="font-medium text-ui">Shared disk</span>
              {m?.containerDiskBytes !== undefined ? (
                <>
                  <Meter label="Shared disk in use" value={m.diskUsedGiB} max={m.diskTotalGiB} />
                  {readout(
                    `${formatBytes(Math.max(0, m.diskTotalGiB - m.diskUsedGiB) * 2 ** 30)} free on node`,
                  )}
                  {readout(
                    m.containerDiskBytes > 0
                      ? `${formatBytes(m.containerDiskBytes)} in this space`
                      : "Measuring this space…",
                  )}
                </>
              ) : (
                readout(null)
              )}
            </>
          ) : (
            <>
              {" "}
              <Dial
                label="Disk"
                unit="GiB"
                value={disk}
                min={limits.diskMin}
                max={limits.diskMax}
                error={errors.disk}
                readOnly={!mayEdit}
                onChange={setDisk}
              />
              <Meter
                label="Disk in use"
                value={m?.diskUsedGiB ?? 0}
                max={m?.diskTotalGiB ?? space.resources.diskGiB}
              />
              {readout(m ? `${m.diskUsedGiB.toFixed(1)} of ${m.diskTotalGiB.toFixed(0)} GB` : null)}
            </>
          )}
        </div>
      </div>
      {showGpu ? (
        <SettingsList>
          <SettingRow
            label="GPU"
            hint={
              nodeGpu || !machine
                ? "Lets programs in the space use this computer's graphics card through Vulkan. On by default; only organization admins can change it."
                : "This computer can't give its GPU to spaces, so the space starts without it."
            }
          >
            <Switch
              label="Give the space this computer's GPU"
              checked={gpu}
              disabled={!mayEditGpu}
              onCheckedChange={setGpuChoice}
            />
          </SettingRow>
        </SettingsList>
      ) : null}
      {free && mayEdit ? <p className="text-ui text-ink-muted">{free}</p> : null}
      {changed ? <SizeNotes check={sized} /> : null}
      {mayEdit ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            disabled={!changed || invalid || set.isPending}
            onClick={() => setConfirm(true)}
          >
            Save
          </Button>
          {changed ? (
            <Button
              variant="ghost"
              onClick={() => {
                setVcpus(String(space.resources.vcpus));
                setMem(String(Math.round(space.resources.memoryMiB / 1024)));
                setDisk(String(space.resources.diskGiB));
                setGpuChoice(null);
                setCapChoice(null);
              }}
            >
              Discard
            </Button>
          ) : null}
        </div>
      ) : null}
      <Outcome
        error={confirm ? null : set.error}
        done={changed ? "Unsaved changes." : set.isSuccess ? "Resources saved." : undefined}
      />
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={stopped ? "Save these resources?" : "Restart with these resources?"}
        confirmLabel={stopped ? "Save resources" : "Save and restart"}
        pending={set.isPending}
        error={set.error}
        onConfirm={() =>
          set.mutate(
            {
              ...(capped ? { vcpus: Number(vcpus), memoryMiB: Number(mem) * 1024 } : {}),
              diskGiB: Number(disk),
              ...(container ? { capped } : {}),
              ...(gpu !== hasGpu ? { gpu } : {}),
            },
            { onSuccess: () => setConfirm(false) },
          )
        }
      >
        <p>
          {resourceChange(space.resources, { ...next, ...(capped ? {} : { capped: false }) })}{" "}
          {stopped
            ? "These changes apply the next time the space starts."
            : "The space restarts now to apply them."}{" "}
          {Number(disk) > space.resources.diskGiB ? "A disk that grew can't be made smaller again." : ""}
        </p>
        {stopped ? null : <p>{restartWords(running)}</p>}
      </ConfirmDialog>
    </Group>
  );
}

function Packages() {
  const space = useSpace();
  const client = useQueryClient();
  const can = useCan(space);
  const env = useTool("space.env.get", {}, { space: space.id });
  const refresh = () => void client.invalidateQueries({ queryKey: toolKey("space.env.get", space.id) });
  const desktop = useToolMutation("desktop.prepare", { space: space.id, onSuccess: refresh });
  const add = useToolMutation("space.env.add", { space: space.id, onSuccess: refresh });
  const remove = useToolMutation("space.env.remove", { space: space.id, onSuccess: refresh });
  const [name, setName] = useState("");
  const lastChange = add.submittedAt > remove.submittedAt ? add : remove;
  const problem = lastChange.data?.error ?? env.data?.error;
  return (
    <Group
      title="System packages"
      note="Alpine packages added to the base image for this space."
      actions={env.data?.pending ? <Chip tone="warning">Pending verification</Chip> : null}
    >
      <Loaded
        query={env}
        label="Loading packages"
        skeleton={<SettingsSkeleton label="Loading packages" rows={2} />}
      >
        {(d) => (
          <div className="flex flex-col gap-1 rounded-md bg-well p-1">
            {space.sandbox === "container" && can("space.env.add") ? (
              <div className="flex flex-wrap gap-2 p-1">
                {can("desktop.prepare") ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={desktop.isPending || add.isPending || remove.isPending}
                    onClick={() => desktop.mutate({})}
                  >
                    {desktop.isPending ? "Preparing desktop…" : "Prepare desktop"}
                  </Button>
                ) : null}
                {can("desktop.prepare") && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={desktop.isPending || add.isPending || remove.isPending}
                    onClick={() => {
                      if (
                        window.confirm(
                          "Prepare your desktop and import this space’s shared Chromium profile, including saved sessions, into your account? Only one member can import it. Existing profiles are left untouched.",
                        )
                      )
                        desktop.mutate({ importProfile: true });
                    }}
                  >
                    Import browser profile
                  </Button>
                )}
                {desktop.data?.serviceId ? (
                  <Link
                    className="text-ui text-ink underline"
                    to={`/spaces/${space.id}/automations/services/${desktop.data.serviceId}`}
                  >
                    Desktop service
                  </Link>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={
                    desktop.isPending ||
                    add.isPending ||
                    remove.isPending ||
                    (!d.pending && envTools.packageSets.browser.every((p) => d.packages.includes(p)))
                  }
                  onClick={() => add.mutate({ sets: ["browser"] })}
                >
                  Add browser
                </Button>
              </div>
            ) : null}
            {d.packages.length === 0 ? (
              <p className="px-4 py-3 text-ui text-ink-muted">No extra packages.</p>
            ) : (
              <ul aria-label="Packages" className="flex flex-col">
                {d.packages.map((p) => (
                  <ListRow
                    key={p}
                    title={<span className="font-mono">{p}</span>}
                    trailing={
                      can("space.env.remove") ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Remove ${p}`}
                          disabled={remove.isPending}
                          onClick={() => remove.mutate({ packages: [p] })}
                        >
                          Remove
                        </Button>
                      ) : null
                    }
                  />
                ))}
              </ul>
            )}
            {can("space.env.add") ? (
              <form
                className="flex gap-2 p-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (name.trim())
                    add.mutate({ packages: name.trim().split(/[\s,]+/) }, { onSuccess: () => setName("") });
                }}
              >
                <input
                  aria-label="Package to add"
                  className={`${field} !bg-sheet font-mono`}
                  placeholder="ffmpeg"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
                <Button type="submit" className="!bg-sheet" disabled={add.isPending || !name.trim()}>
                  Add
                </Button>
              </form>
            ) : null}
          </div>
        )}
      </Loaded>
      {space.sandbox === "container" && (
        <p className="text-ui text-ink-muted">
          Import the shared profile before opening Chromium for the first time. Chromium relies on container
          isolation because its own sandbox cannot run here. Only visit sites you trust.
        </p>
      )}
      <Outcome error={desktop.error} />
      {desktop.data ? (
        <p className="text-ui text-ink-muted">
          {desktop.data.profile &&
            {
              missing: "No shared profile found in this container. ",
              existing: "Your Chromium profile already exists. Nothing was changed. ",
              claimed: "This space’s profile has already been claimed. ",
              imported: "Profile imported. Open Chromium in Desktop after installing the browser. ",
            }[desktop.data.profile]}
          {desktop.data.next}
        </p>
      ) : null}
      <Outcome error={lastChange.error} />
      {problem && env.data?.pending ? <p role="alert">{problem}</p> : null}
    </Group>
  );
}

function Logs() {
  const space = useSpace();
  const can = useCan(space);
  const [shown, setShown] = useState(false);
  const logs = useTool(
    "health.logs",
    { space: space.id, level: "info", limit: 100 },
    { enabled: shown && can("health.logs"), refetchInterval: 5000 },
  );
  if (!can("health.logs")) return null;
  return (
    <Group
      title="Logs"
      note="What the server and the VM have reported for this space. Updates every few seconds while open."
      actions={
        <span className="flex items-center gap-2">
          {shown ? (
            <Button size="sm" variant="ghost" disabled={logs.isFetching} onClick={() => void logs.refetch()}>
              Refresh
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" onClick={() => setShown((v) => !v)}>
            {shown ? "Hide logs" : "Show logs"}
          </Button>
        </span>
      }
    >
      {shown ? (
        <Loaded
          query={logs}
          label="Loading logs"
          empty="No log lines yet."
          isEmpty={(d) => d.lines.length === 0}
        >
          {(d) => (
            <pre className="max-h-80 overflow-auto rounded-md bg-well p-3 font-mono text-micro">
              {d.lines
                .map((l) => `${l.time.slice(11, 19)} ${l.level.padEnd(5)} ${l.component} ${l.message}`)
                .join("\n")}
            </pre>
          )}
        </Loaded>
      ) : null}
    </Group>
  );
}

/** How long an idle harness process lives, how many jobs run at once, and job limits. */
function Limits() {
  const space = useSpace();
  const client = useQueryClient();
  const can = useCan(space);
  const settings = useTool("space.settings.get", {}, { space: space.id });
  const save = useToolMutation("space.settings.set", {
    space: space.id,
    onSuccess: () => void client.invalidateQueries({ queryKey: ["tool", "space.settings.get"] }),
  });
  const mayEdit = can("space.settings.set");
  const [form, setForm] = useState<{
    idle: string;
    limit: string;
    subLimit: string;
    auto: boolean;
    autoLimit: string;
  } | null>(null);
  return (
    <Group title="Limits">
      <Loaded
        query={settings}
        label="Loading limits"
        skeleton={<SettingsSkeleton label="Loading limits" rows={7} />}
      >
        {(d) => {
          const saved = {
            idle: String(d.idleTimeoutMinutes),
            limit: String(d.concurrentJobLimit),
            subLimit: String(d.maxSubagents ?? 0),
            auto: d.autoContinue,
            autoLimit: String(d.autoContinueLimit),
          };
          const v = form ?? saved;
          const dirty =
            v.idle !== saved.idle ||
            v.limit !== saved.limit ||
            v.subLimit !== saved.subLimit ||
            v.auto !== saved.auto ||
            v.autoLimit !== saved.autoLimit;
          const errors = {
            idle: whole(v.idle, 10080),
            limit: /^\d+$/.test(v.limit) && Number(v.limit) <= 100 ? null : "Use 0 to 100.",
            subLimit: /^\d+$/.test(v.subLimit) && Number(v.subLimit) <= 100 ? null : "Use 0 to 100.",
            autoLimit: whole(v.autoLimit, 20),
          };
          const invalid = Boolean(errors.idle || errors.limit || errors.subLimit || errors.autoLimit);
          const num = (key: "idle" | "limit" | "subLimit" | "autoLimit", label: string) => (
            <input
              aria-label={label}
              className={`${field} !bg-sheet sm:!w-24`}
              inputMode="numeric"
              value={v[key]}
              readOnly={!mayEdit}
              aria-invalid={errors[key] ? true : undefined}
              onChange={(e) => setForm({ ...v, [key]: e.target.value })}
            />
          );
          return (
            <form
              className="flex flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                if (!dirty || invalid) return;
                save.mutate(
                  {
                    idleTimeoutMinutes: Number(v.idle),
                    concurrentJobLimit: Number(v.limit),
                    maxSubagents: Number(v.subLimit),
                    autoContinue: v.auto,
                    autoContinueLimit: Number(v.autoLimit),
                  },
                  { onSuccess: () => setForm(null) },
                );
              }}
            >
              <SettingsList label="Limits">
                <SettingRow
                  label="Idle timeout"
                  hint={errors.idle ?? "Minutes before an idle harness process stops."}
                >
                  {num("idle", "Idle timeout in minutes")}
                </SettingRow>
                <SettingRow
                  label="Jobs at once"
                  hint={
                    errors.limit ??
                    (Number(v.limit) === 0
                      ? "Unlimited: every job starts right away. Set a number to make the rest wait their turn."
                      : "0 means unlimited. Jobs beyond this wait their turn.")
                  }
                >
                  {num("limit", "Jobs running at once")}
                </SettingRow>
                <SettingRow
                  label="Max sub-agents at once"
                  hint={
                    errors.subLimit ??
                    "0 means unlimited. Extra TurnPanel sub-jobs wait for a free slot. Built-in harness agents must be limited by the agent."
                  }
                >
                  {num("subLimit", "Max sub-agents at once")}
                </SettingRow>
                <SettingRow
                  label="Continue after usage limits"
                  hint="When automatic switching moves a job to another account, the job carries on by itself. When every account is out, it waits for usage and then carries on."
                >
                  <Switch
                    label="Continue jobs by themselves after a usage limit"
                    checked={v.auto}
                    disabled={!mayEdit}
                    onCheckedChange={(auto) => setForm({ ...v, auto })}
                  />
                </SettingRow>
                {v.auto ? (
                  <SettingRow
                    label="Times in a row"
                    hint={errors.autoLimit ?? "After this many, a job waits for you to continue it."}
                  >
                    {num("autoLimit", "Times a job continues by itself in a row")}
                  </SettingRow>
                ) : null}
              </SettingsList>
              {mayEdit ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" variant="primary" disabled={!dirty || invalid || save.isPending}>
                    Save
                  </Button>
                  {dirty ? (
                    <Button variant="ghost" onClick={() => setForm(null)}>
                      Discard
                    </Button>
                  ) : null}
                </div>
              ) : null}
              <Outcome
                error={save.error}
                done={dirty ? "Unsaved changes." : save.isSuccess ? "Saved." : undefined}
              />
            </form>
          );
        }}
      </Loaded>
    </Group>
  );
}

const duration = (seconds: number): string => {
  if (seconds < 90) return "under 2 minutes";
  if (seconds < 3600 * 2) return `${Math.round(seconds / 60)} minutes`;
  if (seconds < 3600 * 48) return `${Math.round(seconds / 3600)} hours`;
  return `${Math.round(seconds / 86400)} days`;
};

/** The base image: update to the newest, or go back to one this node still keeps. Both say what restarts. */
function ImageUpdate() {
  const space = useSpace();
  const client = useQueryClient();
  const can = useCan(space);
  const machine = useMachine();
  const running = useRunningJobs(space.id);
  const [confirm, setConfirm] = useState<{ version: string; back: boolean } | null>(null);
  const [back, setBack] = useState("");
  const update = useToolMutation("space.image.update", {
    space: space.id,
    onSuccess: () => {
      setConfirm(null);
      void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
      void client.invalidateQueries({ queryKey: ["tool", "spaces.get"] });
    },
  });
  const latest = space.latestImageVersion;
  const current = space.imageVersion;
  const behind = imageBehind(space) && latest && current;
  const release = space.latestImageRelease;
  const older = (machine?.baseImage.kept ?? [])
    .filter((v) => current && compareVersions(v, current) < 0)
    .sort((x, y) => compareVersions(y, x));
  const previous = update.data && !update.data.rolledBack ? update.data.previous : null;
  const targets = [...new Set([...(previous ? [previous] : []), ...older])];
  const choice = targets.includes(back) ? back : (targets[0] ?? "");
  const mayChange = can("space.image.update");
  return (
    <>
      {behind ? (
        <Callout
          tone={release?.security ? "warning" : "info"}
          title={
            release?.security
              ? "A security update to the base image is on this node"
              : "A newer base image is on this node"
          }
        >
          <span className="flex flex-col items-start gap-2">
            <span>
              This space runs {current}, behind by{" "}
              {pluralise(behindBy(current, latest, machine?.baseImage.kept), "version")}. {latest} is
              available. Updating restarts the VM on the new image and keeps the old one to go back to if it
              doesn't boot.
            </span>
            {release?.notes ? <span>{release.notes}</span> : null}
            {release?.notesUrl ? (
              <a
                href={release.notesUrl}
                target="_blank"
                rel="noreferrer noopener"
                className="font-medium link"
              >
                What's new in {latest}
              </a>
            ) : null}
            {mayChange ? (
              <Button size="sm" onClick={() => setConfirm({ version: latest, back: false })}>
                Update to {latest}
              </Button>
            ) : (
              <span className="font-medium text-ink">Ask an admin to update this space.</span>
            )}
          </span>
        </Callout>
      ) : null}
      {mayChange && targets.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-ui text-ink-muted">Go back to an earlier image</span>
          <Select
            label="Earlier base image"
            size="sm"
            width="w-52"
            value={choice}
            onValueChange={setBack}
            options={targets.map((v) => ({ value: v, label: v }))}
          />
          <Button size="sm" variant="ghost" onClick={() => setConfirm({ version: choice, back: true })}>
            Roll back
          </Button>
        </div>
      ) : null}
      {update.data?.rolledBack ? (
        <Callout tone="warning" role="alert" title="The update was rolled back">
          The new image didn't boot, so the space is back on {update.data.imageVersion}.
        </Callout>
      ) : null}
      <ConfirmDialog
        open={Boolean(confirm)}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={confirm?.back ? "Go back to an earlier image?" : "Update the base image?"}
        confirmLabel={confirm?.back ? "Roll back and restart" : "Update and restart"}
        pending={update.isPending}
        error={update.error}
        onConfirm={() => confirm && update.mutate({ version: confirm.version })}
      >
        <p>
          The space restarts on {confirm?.version}. Its system layer starts empty and the environment file is
          applied again; your files and installed harnesses stay. {restartWords(running)}
        </p>
      </ConfirmDialog>
    </>
  );
}

/** Start, Restart and Pause (stop) for the VM, each saying which jobs it cuts off (spaces/vm.tsx). */
function VmControls() {
  const space = useSpace();
  const vm = useVmControls(space);
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {vm.stopped && vm.may.start ? (
          <Button size="sm" variant="tonal" disabled={vm.starting} onClick={vm.start}>
            {vm.starting ? "Starting" : "Start"}
          </Button>
        ) : null}
        {vm.may.restart ? (
          <Button size="sm" variant="ghost" disabled={!vm.settled} onClick={vm.askRestart}>
            Restart
          </Button>
        ) : null}
        {vm.may.stop ? (
          <Button size="sm" variant="ghost" disabled={vm.status !== "running"} onClick={vm.askStop}>
            Pause
          </Button>
        ) : null}
      </div>
      <Outcome error={vm.error} />
      {vm.dialogs}
    </>
  );
}

const DOT: Record<string, "ok" | "running" | "failed" | "none"> = {
  running: "ok",
  starting: "running",
  restarting: "running",
  stopping: "running",
  stopped: "none",
  crashed: "failed",
  unavailable: "failed",
};

function Terminal() {
  const space = useSpace();
  return (
    <Group
      title="Terminal"
      note="A shell as your own Linux user in this space's VM, with tabs. The quick terminal opens over the current page."
      actions={
        <Link
          to={spacePath(space.id, "terminal")}
          className="inline-flex h-8 items-center rounded-sm px-3 text-ui font-medium text-ink-muted hover:bg-wash hover:text-ink"
        >
          Open terminal
        </Link>
      }
    >
      {space.status !== "running" ? (
        <p className="text-ui text-ink-muted">The terminal opens when the space is running.</p>
      ) : null}
    </Group>
  );
}

export function RuntimeSettings() {
  const space = useSpace();
  const can = useCan(space);
  const word = statusWord(space.status) ?? "Running";
  const regular = space.kind === "regular";
  const container = regular && space.sandbox === "container";
  return (
    <>
      {regular ? <SwitchToContainer /> : null}
      <Group title="Status">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ui">
          <StatusDot look={DOT[space.status] ?? "none"} />
          <span className="font-medium">{word}</span>
          <span className="text-ink-muted">
            {runsOnHost(space) ? `${space.homeNodeName} (the host)` : space.homeNodeName}
          </span>
          {regular ? (
            <span className="font-mono text-micro text-ink-subtle">
              {space.imageVersion ?? "image not recorded"}
            </span>
          ) : null}
          {regular && space.latestImageVersion && space.imageVersion ? (
            imageBehind(space) ? (
              <Chip tone="warning">Behind</Chip>
            ) : (
              <Chip tone="success">Up to date</Chip>
            )
          ) : null}
          {regular && space.uptimeSeconds != null ? (
            <span className="text-ink-muted">{`up ${duration(space.uptimeSeconds)}`}</span>
          ) : null}
          {container ? <Chip>Container</Chip> : null}
        </p>
        {container ? (
          <Callout title="Runs in a container">
            The space is kept apart like a VM's, with its own users, network and limits, but it shares{" "}
            {space.homeNodeName}'s Linux kernel, so a flaw in the kernel could let a program out where a VM
            would hold. Its disk size is not enforced: the disk in use below is measured every few minutes. It
            has no GPU.
          </Callout>
        ) : null}
        {runsOnHost(space) ? (
          <Callout tone="warning" title="No VM">
            {space.name} runs directly on {space.homeNodeName}, as this computer's user account, so it has no
            VM to start or stop, no base image and no resources of its own: its jobs use the computer's. They
            can read and change anything that account can.
          </Callout>
        ) : null}
        {regular ? <VmControls /> : null}
        {regular ? <ImageUpdate /> : null}
        {space.status === "crashed" ? (
          <Callout tone="warning" title="The space's VM crashed">
            It stopped on its own more than it should, so it was left off. The logs below say why. Start it
            when you have looked.
          </Callout>
        ) : null}
        {space.status === "unavailable" ? (
          <Callout tone="warning">This space's node can't be reached, so live usage isn't updating.</Callout>
        ) : null}
      </Group>
      {regular ? <Resources /> : null}
      {regular ? <Packages /> : null}
      <Limits />
      <Logs />
      {regular && can("terminal.open") ? <Terminal /> : null}
    </>
  );
}
