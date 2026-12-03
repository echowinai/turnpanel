/**
 * The one status mark (design.md: signal hierarchy). A state that needs a person is solid warning with a halo,
 * work happening on its own is a quiet hollow ring, a failure is solid error, healthy is solid accent, absent
 * (not installed, turned off) is a hollow muted ring, and nothing to say is empty space of the same size so rows keep their alignment. The word beside it carries the
 * state; the dot only backs it up.
 */
export type DotLook = "attention" | "running" | "failed" | "ok" | "off" | "none";

export function StatusDot({ look, small = false }: { look: DotLook | { dot: DotLook }; small?: boolean }) {
  const dot = typeof look === "string" ? look : look.dot;
  const sz = small ? "size-2.5" : "size-3";
  if (dot === "attention")
    return (
      <span
        aria-hidden="true"
        className={`${sz} shrink-0 rounded-full bg-warning ring-4 ring-[color-mix(in_oklab,var(--color-warning)_25%,transparent)]`}
      />
    );
  if (dot === "running")
    return (
      <span
        aria-hidden="true"
        className={`working-ring ${sz} shrink-0 rounded-full border-2 border-accent`}
      />
    );
  if (dot === "failed") return <span aria-hidden="true" className={`${sz} shrink-0 rounded-full bg-error`} />;
  if (dot === "ok") return <span aria-hidden="true" className={`${sz} shrink-0 rounded-full bg-accent`} />;
  if (dot === "off")
    return (
      <span aria-hidden="true" className={`${sz} shrink-0 rounded-full border-2 border-ink-subtle/60`} />
    );
  return <span aria-hidden="true" className={`${sz} shrink-0`} />;
}
