import { useState } from "react";
import { useTool } from "../api/hooks";
import type { ToolInput, ToolOutput } from "../api/tools";
import { Callout, Labeled, RadioGroup, Select } from "../design/kit";

export type Capacity = ToolOutput<"spaces.capacity">;
export type PresetId = Capacity["presets"][number]["id"];
/** "uncapped" is a container's own default: no CPU or memory limit, all of the machine's. */
export type ResourcePick = PresetId | "custom" | "uncapped";
export interface Sized {
  vcpus: number;
  memoryMiB: number;
  diskGiB: number;
}

const gb = (mib: number) => Math.floor(mib / 1024);

/** "2 CPU · 4 GB memory · 20 GB disk", or without the disk for the short summary. */
export function resourceSummary(r: Sized, opts: { disk?: boolean; words?: boolean } = {}): string {
  const { disk = true, words = true } = opts;
  return [
    `${r.vcpus} CPU`,
    `${gb(r.memoryMiB)} GB${words ? " memory" : ""}`,
    ...(disk ? [`${r.diskGiB} GB disk`] : []),
  ].join(" · ");
}

/** "8 CPU and 12 GB free on this machine", from what its spaces already have; null when the machine is unknown. */
export function capacityLine(cap: Capacity | undefined): string | null {
  if (!cap?.free || !cap.host) return null;
  return `${cap.free.vcpus} CPU and ${gb(cap.free.memoryMiB)} GB free on ${cap.nodeName}, with ${cap.host.diskFreeGiB} GB of disk free.`;
}

// Valid steps for each value, so there is no free text to get wrong.
const CPU_STEPS = [1, 2, 3, 4, 6, 8, 10, 12, 16, 20, 24, 32, 48, 64];
const MEMORY_STEPS = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024];
const DISK_STEPS = [5, 10, 20, 30, 50, 75, 100, 150, 200, 300, 500, 750, 1000, 1500, 2000, 4000];

/** The steps up to `max`, always with `keep` (the current value) and `min` so neither falls off the list. */
export function steps(list: number[], max: number, keep?: number, min = 1): number[] {
  const out = new Set(list.filter((n) => n >= min && n <= max));
  if (keep !== undefined) out.add(keep);
  if (out.size === 0) out.add(Math.max(min, Math.min(max, list[0] ?? 1)));
  return [...out].sort((a, b) => a - b);
}

export interface ResourceCheck {
  /** Values more than the machine can give one space; the server refuses them. */
  errors: string[];
  /** Values that fit but, with the other spaces, leave the machine short; allowed. */
  warnings: string[];
}

/**
 * What to say about a size on this machine. `current` is what a space being resized has now. A container may go over
 * what is free beside the other spaces without a word: its CPU and memory are only ceilings (space-runtime.md
 * section 4).
 */
export function checkSize(r: Sized, cap: Capacity | undefined, current?: Sized): ResourceCheck {
  const out: ResourceCheck = { errors: [], warnings: [] };
  if (!cap?.limits || !cap.free) return out;
  const { limits, free } = cap;
  const container = cap.sandbox === "container";
  const grows = (k: keyof Sized) => !current || r[k] > current[k];
  if (grows("vcpus") && r.vcpus > limits.vcpus)
    out.errors.push(
      `This machine has ${limits.vcpus} cores, so a space can have at most ${limits.vcpus} CPU.`,
    );
  if (grows("memoryMiB") && r.memoryMiB > limits.memoryMiB)
    out.errors.push(
      container
        ? `This machine has ${gb(limits.memoryMiB)} GB of memory, so a container can be capped at most at that.`
        : `A space can have at most ${gb(limits.memoryMiB)} GB of memory here: the rest stays with the computer and TurnPanel.`,
    );
  if (grows("diskGiB") && r.diskGiB > limits.diskGiB)
    out.errors.push(`This machine's disk is ${limits.diskGiB} GB, so a space's disk can be at most that.`);
  if (out.errors.length > 0) return out;
  if (!container && grows("memoryMiB") && r.memoryMiB > free.memoryMiB)
    out.warnings.push(
      `Only ${gb(free.memoryMiB)} GB of memory is free beside the other spaces. With them all busy, the computer may slow down or a space may run short.`,
    );
  if (!container && grows("vcpus") && r.vcpus > free.vcpus)
    out.warnings.push(
      `The other spaces already have most of the CPU. They share it, so busy spaces will slow each other down.`,
    );
  if (cap.host && grows("diskGiB") && r.diskGiB > cap.host.diskFreeGiB)
    out.warnings.push(
      `The disk has ${cap.host.diskFreeGiB} GB free. A space's disk only takes what it uses, but it can't fill more than is free.`,
    );
  return out;
}

/**
 * The resources a new space is made with (space-runtime.md section 4): a container is uncapped and a VM Standard until
 * the person picks another preset or Custom. `input` is what `spaces.create` is given: nothing while the default
 * stands, so the server's default applies (a container's Standard is named, since it caps it).
 */
export function useResourceChoice(enabled: boolean, sandbox: "vm" | "container" | "host" = "vm") {
  const container = sandbox === "container";
  const capacity = useTool("spaces.capacity", sandbox === "host" ? {} : { sandbox }, {
    enabled: enabled && sandbox !== "host",
    retry: false,
  });
  const cap = capacity.data;
  const [chosen, setPick] = useState<ResourcePick | null>(null);
  // Uncapped is a container's alone: a VM falls back to Standard.
  const pick: ResourcePick =
    chosen === "uncapped" && !container ? "standard" : (chosen ?? (container ? "uncapped" : "standard"));
  const [custom, setCustom] = useState<Sized | null>(null);
  const preset = (id: PresetId) => cap?.presets.find((p) => p.id === id);
  const standard = preset("standard");
  const size: Sized | undefined =
    pick === "uncapped"
      ? undefined
      : pick === "custom"
        ? (custom ?? standard)
        : (preset(pick) ?? (pick === "standard" ? undefined : standard));
  const input: Pick<ToolInput<"spaces.create">, "preset" | "cpu" | "memoryGb" | "diskGb"> = pick ===
  "uncapped"
    ? {}
    : pick === "custom"
      ? size
        ? { cpu: size.vcpus, memoryGb: gb(size.memoryMiB), diskGb: size.diskGiB }
        : {}
      : pick === "standard" && !container
        ? {}
        : { preset: pick };
  return {
    capacity: cap,
    pick,
    setPick: (p: ResourcePick) => {
      // Custom starts from what was shown, so switching to it changes nothing yet.
      if (p === "custom" && !custom && size) setCustom(size);
      setPick(p);
    },
    size,
    setCustom,
    input,
    check: size ? checkSize(size, cap) : { errors: [], warnings: [] },
    reset: () => {
      setPick(null);
      setCustom(null);
    },
  };
}
export type ResourceChoice = ReturnType<typeof useResourceChoice>;

/** The three values as selects with valid steps, up to what the machine can give one space. */
export function SizeFields({
  size,
  onChange,
  cap,
  current,
  disabled,
}: {
  size: Sized;
  onChange: (size: Sized) => void;
  cap: Capacity | undefined;
  /** What a space being resized has: its disk can't go below it. */
  current?: Sized;
  disabled?: boolean;
}) {
  const limits = cap?.limits;
  const opts = (list: number[], unit: string) =>
    list.map((n) => ({ value: String(n), label: `${n} ${unit}` }));
  const cpu = steps(CPU_STEPS, limits?.vcpus ?? 64, current?.vcpus ?? size.vcpus);
  const mem = steps(
    MEMORY_STEPS,
    gb(limits?.memoryMiB ?? 1024 ** 2),
    gb(current?.memoryMiB ?? size.memoryMiB),
  );
  const diskMin = current?.diskGiB ?? 1;
  const disk = steps(
    DISK_STEPS,
    Math.max(diskMin, limits?.diskGiB ?? 4000),
    current?.diskGiB ?? size.diskGiB,
    diskMin,
  );
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <Labeled label="CPU">
        <Select
          label="CPU"
          value={String(size.vcpus)}
          onValueChange={(v) => onChange({ ...size, vcpus: Number(v) })}
          options={opts(cpu, "CPU")}
          disabled={disabled}
        />
      </Labeled>
      <Labeled label="Memory">
        <Select
          label="Memory"
          value={String(gb(size.memoryMiB))}
          onValueChange={(v) => onChange({ ...size, memoryMiB: Number(v) * 1024 })}
          options={opts(mem, "GB")}
          disabled={disabled}
        />
      </Labeled>
      <Labeled label="Disk" hint={current ? "Can grow, not shrink" : undefined}>
        <Select
          label="Disk"
          value={String(size.diskGiB)}
          onValueChange={(v) => onChange({ ...size, diskGiB: Number(v) })}
          options={opts(disk, "GB")}
          disabled={disabled}
        />
      </Labeled>
    </div>
  );
}

/** The errors and warnings of `checkSize`, errors first. */
export function SizeNotes({ check }: { check: ResourceCheck }) {
  if (check.errors.length === 0 && check.warnings.length === 0) return null;
  return (
    <Callout
      tone={check.errors.length > 0 ? "danger" : "warning"}
      role={check.errors.length > 0 ? "alert" : undefined}
    >
      {[...check.errors, ...check.warnings].map((t) => (
        <p key={t}>{t}</p>
      ))}
    </Callout>
  );
}

/**
 * The Resources section of New space (screens.md section 1): a closed disclosure whose summary says the size, holding
 * the presets with a line each, Custom with its three selects, the machine's free capacity, and notes on what a
 * size costs the machine.
 */
export function ResourceChoiceFields({
  choice,
  sandbox,
}: {
  choice: ResourceChoice;
  sandbox: "vm" | "container";
}) {
  const { capacity: cap, pick, size } = choice;
  const [open, setOpen] = useState(false);
  const container = sandbox === "container";
  const label =
    pick === "uncapped"
      ? "Uncapped"
      : pick === "custom"
        ? "Custom"
        : (cap?.presets.find((p) => p.id === pick)?.label ?? "Standard");
  const options = [
    ...(container
      ? [
          {
            value: "uncapped" as ResourcePick,
            label: "Uncapped (default)",
            hint: "All of this machine's CPU and memory, as it needs them.",
          },
        ]
      : []),
    ...(cap?.presets ?? []).map((p) => {
      const over = checkSize(p, cap).errors.length > 0;
      return {
        value: p.id as ResourcePick,
        label: p.id === "standard" && !container ? `${p.label} (default)` : p.label,
        hint: over ? `${resourceSummary(p)}. More than this machine can give.` : resourceSummary(p),
        disabled: over && p.id !== pick,
      };
    }),
    { value: "custom" as ResourcePick, label: "Custom", hint: "Pick the CPU, memory and disk." },
  ];
  const free = capacityLine(cap);
  const hasNotes = choice.check.errors.length > 0 || choice.check.warnings.length > 0;
  return (
    <details
      className="flex flex-col gap-2"
      open={open || hasNotes}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="w-fit cursor-pointer rounded-xs text-ui font-medium text-ink-muted hover:text-ink">
        Resources
        <span className="font-normal text-ink-subtle">
          {" "}
          {size
            ? `${label} · ${resourceSummary(size, { disk: false, words: false })}`
            : pick === "uncapped"
              ? `${label} · all CPU and memory`
              : label}
        </span>
      </summary>
      <div className="mt-2 flex flex-col gap-3">
        {cap ? (
          <RadioGroup label="Resources" value={pick} onValueChange={choice.setPick} options={options} />
        ) : (
          <p className="text-ui text-ink-muted">
            {container
              ? "The space can use all of this machine's CPU and memory."
              : "The space gets the standard size for this machine."}
          </p>
        )}
        {pick === "custom" && size ? <SizeFields size={size} onChange={choice.setCustom} cap={cap} /> : null}
        {free && !container ? <p className="text-ui text-ink-muted">{free}</p> : null}
        <p className="text-micro text-ink-subtle">
          {sandbox === "vm"
            ? "A VM holds all of its memory while it runs, so other spaces and apps have that much less."
            : pick === "uncapped"
              ? "A container takes CPU and memory only as it uses them, so it can share the whole machine with the other spaces."
              : "A container takes memory only as it uses it, up to this limit, so containers may together be given more than the machine has."}{" "}
          CPU is shared with the other spaces. You can change all of this later in the space's Runtime
          settings.
        </p>
        <SizeNotes check={choice.check} />
      </div>
    </details>
  );
}
