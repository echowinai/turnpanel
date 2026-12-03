import type { ReactNode } from "react";

export interface Segment<V extends string> {
  id: V;
  label: string;
  /** A count shown after the label. */
  count?: number | undefined;
}

/**
 * A short row of exclusive choices that switch a view or a filter (v1's SEGMENTED tabs). `kind="tab"` marks the
 * choices as tabs of the page below; `kind="filter"` as buttons that filter a list.
 */
export function Segmented<V extends string>({
  label,
  segments,
  value,
  onChange,
  kind = "tab",
  trailing,
}: {
  label: string;
  segments: readonly Segment<V>[];
  value: V;
  onChange: (id: V) => void;
  kind?: "tab" | "filter";
  trailing?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div
        {...{ role: kind === "tab" ? "tablist" : "group", "aria-label": label }}
        className={`flex max-w-full gap-1 overflow-x-auto rounded-md bg-well p-1 ${kind === "filter" ? "flex-wrap" : ""}`}
      >
        {segments.map((s, index) => {
          const active = s.id === value;
          return (
            <button
              key={s.id}
              type="button"
              {...(kind === "tab" ? { role: "tab", "aria-selected": active } : { "aria-pressed": active })}
              tabIndex={kind === "tab" && !active ? -1 : undefined}
              onKeyDown={(event) => {
                if (kind !== "tab") return;
                const nextIndex = {
                  ArrowLeft: (index - 1 + segments.length) % segments.length,
                  ArrowRight: (index + 1) % segments.length,
                  Home: 0,
                  End: segments.length - 1,
                }[event.key as "ArrowLeft" | "ArrowRight" | "Home" | "End"];
                const next = segments[nextIndex];
                if (!next) return;
                event.preventDefault();
                event.currentTarget.parentElement?.querySelectorAll("button")[nextIndex]?.focus();
                onChange(next.id);
              }}
              onClick={() => onChange(s.id)}
              className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-sm px-3 text-ui transition-colors duration-150 coarse:h-11 ${active ? "bg-sheet font-medium text-ink shadow-float" : "text-ink-muted hover:bg-wash hover:text-ink"}`}
            >
              {s.label}
              {s.count !== undefined ? (
                <span className={`tabular-nums text-micro ${active ? "text-splash-ink" : "text-ink-subtle"}`}>
                  {s.count}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      {trailing}
    </div>
  );
}
