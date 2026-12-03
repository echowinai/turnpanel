import type { MachineSpecs } from "@turnpanel/api";
import type { IconName } from "@turnpanel/app-sdk/react";
import { Icon, WidgetBar } from "@turnpanel/app-sdk/react";
import type { ReactNode } from "react";
import { formatBytes } from "../design/format";

export function ResourceRow({
  icon,
  label,
  percent,
  value,
}: {
  icon: IconName;
  label: string;
  percent?: number;
  value: string;
}) {
  const usage = percent === undefined ? "Not reported" : `${Math.round(percent)}%`;
  return (
    <WidgetBar
      label={`${label}: ${value}, ${usage}`}
      value={percent}
      icon={<Icon name={icon} size={16} />}
      caption={label}
      aside={value}
    />
  );
}

function SpecIcon({ name, label }: { name: IconName; label: string }) {
  return (
    <span title={label} className="inline-flex shrink-0">
      <Icon name={name} size={16} label={label} />
    </span>
  );
}

/**
 * The head of one machine in the stats widget, the same shape for the computer and the space's VM: a glyph, the
 * machine's name, then a quiet truncated line (full text on hover).
 */
export function SectionHead({
  glyph,
  name,
  note,
  title,
}: {
  glyph: ReactNode;
  name: string;
  note?: string;
  title?: string;
}) {
  return (
    <p title={title ?? note} className="flex min-w-0 items-center gap-1.5 text-micro">
      <span className="inline-flex size-4 shrink-0 items-center justify-center">{glyph}</span>
      <span className="shrink-0 font-semibold text-ink-muted">{name}</span>
      {note ? <span className="min-w-0 truncate text-ink-subtle">{note}</span> : null}
    </p>
  );
}

export function MachineLine({ specs }: { specs?: MachineSpecs }) {
  const text = specs ? `${specs.processor} · ${specs.architecture} · ${specs.os}` : undefined;
  return (
    <SectionHead
      glyph={<SpecIcon name="machine" label="Machine" />}
      name="Computer"
      {...(text ? { note: text, title: `${text} · ${specs?.kernel}` } : {})}
    />
  );
}

export function MachineDetails({ specs, cores }: { specs?: MachineSpecs; cores?: number }) {
  if (!specs) return <p className="text-micro text-ink-subtle">Machine specifications not reported yet.</p>;
  return (
    <div className="space-y-2 break-words text-micro text-ink-subtle">
      <p>
        {specs.processor} · {specs.architecture}
      </p>
      <p className="flex items-center gap-1.5">
        <SpecIcon name="cpu" label="CPU" /> {cores ?? specs.hostCores}
        {cores !== undefined && cores !== specs.hostCores ? ` of ${specs.hostCores}` : ""} cores
      </p>
      <p className="flex items-center gap-1.5">
        <SpecIcon name="machine" label="Operating system" /> {specs.os} · {specs.kernel}
      </p>
      {specs.gpus.map((gpu, i) => (
        <p className="flex items-center gap-1.5" key={`${gpu.name}-${i}`}>
          <SpecIcon name="gpu" label="GPU" /> {gpu.name}
          {gpu.memoryBytes !== undefined ? ` · ${formatBytes(gpu.memoryBytes)}` : ""}
        </p>
      ))}
    </div>
  );
}
