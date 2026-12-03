import type { ToolOutput } from "../api/tools";

export type Vitals = ToolOutput<"machine.vitals">;

/** Which GPU rows the widgets and the folded strip may draw (v1's `gpu-widget.ts`, over `machine.vitals`). */
export interface GpuWidgetState {
  /** Utilisation for the gauge and the strip's dot, or undefined to draw neither. */
  usagePct: number | undefined;
  /** Dedicated video memory total, or undefined to draw no VRAM bar. */
  vramTotalBytes: number | undefined;
  vramUsedBytes: number | undefined;
  /** 0 to 100, or undefined when only the total is known. */
  vramPct: number | undefined;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * A row earns its place only with a real reading: a GPU the machine lists but cannot measure draws no gauge,
 * not an empty track, and a machine with no GPU draws none of the three. Unified memory (Apple silicon) reports
 * no video memory total, so the VRAM bar stays off there.
 */
export function resolveGpuWidget(gpu: Vitals["gpu"] | undefined): GpuWidgetState {
  if (!gpu)
    return { usagePct: undefined, vramTotalBytes: undefined, vramUsedBytes: undefined, vramPct: undefined };
  const total = finite(gpu.vramTotalBytes) && gpu.vramTotalBytes > 0 ? gpu.vramTotalBytes : undefined;
  const used = total !== undefined && finite(gpu.vramUsedBytes) ? gpu.vramUsedBytes : undefined;
  return {
    usagePct: finite(gpu.usagePct) ? gpu.usagePct : undefined,
    vramTotalBytes: total,
    vramUsedBytes: used,
    vramPct:
      total !== undefined && used !== undefined
        ? Math.max(0, Math.min(100, (used / total) * 100))
        : undefined,
  };
}

/** Load states use the spectrum: mint is healthy, amber working hard, coral critical. */
export const loadTone = (pct: number): "error" | "warning" | "accent" =>
  pct >= 90 ? "error" : pct >= 70 ? "warning" : "accent";

export const pctOf = (used: number, total: number): number => (total > 0 ? (used / total) * 100 : 0);
