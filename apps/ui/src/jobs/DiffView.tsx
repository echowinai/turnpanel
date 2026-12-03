import { useMemo } from "react";
import type { ToolCall } from "./transcript";

type Diff = NonNullable<ToolCall["diff"]>[number];
interface DiffLine {
  kind: "add" | "del" | "same" | "hunk";
  text: string;
}

const MAX_LINES = 600;

/** A unified diff's lines, or a line diff of before and after when only those were given. */
export function diffLines(diff: Diff): DiffLine[] | null {
  if (diff.unified !== undefined) {
    // The file's path is the caption, so the "---" and "+++" header lines before the first hunk say nothing more.
    const raw = diff.unified.split("\n");
    const firstHunk = raw.findIndex((t) => t.startsWith("@@"));
    const body =
      firstHunk > 0 && raw.slice(0, firstHunk).every((t) => /^(---|\+\+\+|diff |index )/.test(t))
        ? raw.slice(firstHunk)
        : raw;
    return body.map((text) => {
      if (text.startsWith("@@")) return { kind: "hunk", text };
      if (text.startsWith("+") && !text.startsWith("+++")) return { kind: "add", text };
      if (text.startsWith("-") && !text.startsWith("---")) return { kind: "del", text };
      return { kind: "same", text };
    });
  }
  const before = (diff.before ?? "").split("\n");
  const after = (diff.after ?? "").split("\n");
  if (before.length > MAX_LINES || after.length > MAX_LINES) return null;
  // A longest-common-subsequence table is fine at this size and keeps the diff exact.
  const table: number[][] = Array.from({ length: before.length + 1 }, () =>
    new Array<number>(after.length + 1).fill(0),
  );
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      const row = table[i] as number[];
      row[j] =
        before[i] === after[j]
          ? ((table[i + 1] as number[])[j + 1] as number) + 1
          : Math.max((table[i + 1] as number[])[j] as number, row[j + 1] as number);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      out.push({ kind: "same", text: ` ${before[i]}` });
      i++;
      j++;
    } else if (((table[i + 1] as number[])[j] as number) >= ((table[i] as number[])[j + 1] as number)) {
      out.push({ kind: "del", text: `-${before[i++]}` });
    } else {
      out.push({ kind: "add", text: `+${after[j++]}` });
    }
  }
  while (i < before.length) out.push({ kind: "del", text: `-${before[i++]}` });
  while (j < after.length) out.push({ kind: "add", text: `+${after[j++]}` });
  return out;
}

/** Rows are tinted and carry a sign, so colour is never the only signal. */
const LOOK: Record<DiffLine["kind"], string> = {
  add: "bg-accent/15 text-ink",
  del: "bg-error/10 text-ink",
  hunk: "text-ink-subtle",
  same: "text-ink-muted",
};
const SIGN: Record<DiffLine["kind"], string> = { add: "+", del: "\u2212", hunk: "", same: "" };

/**
 * One changed file as v1 drew it: a mono readout on the well ground with the path and the counts above, then the
 * lines, each in a 24px sign gutter. The box scrolls both ways; rows span the widest line.
 */
/** `tall`: no height cap of its own, for a surface that scrolls itself (the request panel). */
export function DiffView({ diff, tall = false }: { diff: Diff; tall?: boolean }) {
  const lines = useMemo(() => diffLines(diff), [diff]);
  const added = lines?.filter((l) => l.kind === "add").length ?? 0;
  const removed = lines?.filter((l) => l.kind === "del").length ?? 0;
  return (
    <figure className={`${tall ? "" : "max-h-64"} overflow-auto rounded-lg bg-well font-mono text-micro`}>
      <figcaption className="sticky left-0 flex items-baseline justify-between gap-3 px-3 py-2 text-ink-muted">
        <span className="min-w-0 truncate" title={diff.path}>
          {diff.path}
        </span>
        {lines ? (
          <span className="shrink-0 tabular-nums">
            <span className="text-accent-deep">+{added}</span>{" "}
            <span className="text-error-ink">-{removed}</span>
          </span>
        ) : null}
      </figcaption>
      {lines ? (
        <div className="w-max min-w-full pb-1">
          {lines.map((l, i) => (
            <div key={i} className={`flex pr-3 ${LOOK[l.kind]}`}>
              <span
                aria-hidden="true"
                className={`w-6 shrink-0 select-none text-center ${
                  l.kind === "add"
                    ? "text-accent-deep"
                    : l.kind === "del"
                      ? "text-error-ink"
                      : "text-ink-subtle"
                }`}
              >
                {SIGN[l.kind]}
              </span>
              <span className="whitespace-pre [tab-size:2]">
                {l.kind === "add" || l.kind === "del"
                  ? l.text.slice(1) || " "
                  : l.text.replace(/^ /, "") || " "}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <p className="px-3 pb-3 text-ui text-ink-muted">This file is too large to compare here.</p>
      )}
    </figure>
  );
}
