import { toolPermissionPresentation } from "@turnpanel/api";
import type { ComponentType, ReactNode, SVGProps } from "react";
import { STEP_GLYPH, STEP_TONE } from "./ToolCalls";

const TILE = {
  neutral: STEP_TONE.neutral,
  done: STEP_TONE.done,
  failed: STEP_TONE.failed,
  warning: "bg-warning/15 text-warning-ink",
} as const;

/**
 * A one-line aside in the run (a decision, a notice, how a turn ended), drawn like a tool call's row: the icon in
 * the same small tile, then quiet text.
 */
export function QuietLine({
  icon: Icon,
  tone = "neutral",
  children,
}: {
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  tone?: keyof typeof TILE;
  children: ReactNode;
}) {
  return (
    <p
      className={`flex items-start gap-2 py-1 text-ui coarse:py-3 ${tone === "warning" ? "text-warning-ink" : "text-ink-muted"}`}
    >
      <span aria-hidden="true" className={`${STEP_GLYPH} ${TILE[tone]}`}>
        <Icon className="size-3.5" />
      </span>
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </p>
  );
}

/**
 * An approval's title as a person reads it. A TurnPanel or connected tool arrives as its raw name
 * ("Allow Int Productivity Jobs Start: TurnPanel _int_productivity_jobs_start"); that becomes
 * "Allow productivity: jobs start". Any other title is left alone.
 */
export function cleanApprovalTitle(title: string): string {
  const candidate = title.replace(/^(Allow|Deny|Run|Use)\s+/i, "").replace(/\?$/, "");
  const label = toolPermissionPresentation({ name: candidate, status: "running" });
  if (label.source !== "native")
    return title.startsWith("Deny ") ? label.sentence.replace(/^Allow /, "Deny ") : label.sentence;
  const verb = /^(Allow|Deny|Run|Use)\s/.exec(title)?.[1] ?? "Allow";
  const int = /(?:^|[\s:])_?int[_.]([a-z0-9-]+)[_.]([a-z0-9_.-]+)\??$/i.exec(title);
  const words = (s: string) => s.replace(/[_.]+/g, " ").trim();
  if (int?.[1] && int[2]) return `${verb} ${int[1]}: ${words(int[2])}`;
  const tp = /TurnPanel:?\s+_?(?:mcp__turnpanel__)?([a-z0-9_.-]+)\??$/i.exec(title);
  if (tp?.[1] && /^Allow\s/.test(title)) {
    const [family, ...rest] = tp[1].split(/[_.]/);
    return rest.length ? `${verb} TurnPanel ${family}: ${rest.join(" ")}` : `${verb} TurnPanel ${family}`;
  }
  return title;
}
