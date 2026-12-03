import { field } from "../design/button";

/**
 * How the first space starts (screens.md section 3): empty, from a GitHub repository, or from an example. Whatever
 * is picked becomes the first job's suggested prompt on the last page, so the agent does the work in the space, with
 * the person watching, instead of setup doing it out of sight.
 */
export type StartingPoint = { kind: "empty" } | { kind: "repo"; repo: string } | { kind: "example" };

const KEY = "turnpanel.setup.start";

export function readStart(): StartingPoint {
  try {
    const parsed = JSON.parse(window.sessionStorage.getItem(KEY) ?? "null") as StartingPoint | null;
    if (parsed?.kind === "repo" && typeof parsed.repo === "string") return parsed;
    if (parsed?.kind === "example") return parsed;
  } catch {
    // Nothing kept: start empty.
  }
  return { kind: "empty" };
}

export function writeStart(start: StartingPoint): void {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify(start));
  } catch {
    // The last page then suggests the general first prompt.
  }
}

/** A repository address as given (`owner/name`, or a github.com or other https address), or null when it isn't one. */
export function repoUrl(text: string): string | null {
  const t = text.trim();
  if (/^[\w.-]+\/[\w.-]+$/.test(t)) return `https://github.com/${t}`;
  try {
    const url = new URL(t);
    return url.protocol === "https:" && url.pathname.split("/").filter(Boolean).length >= 2 ? t : null;
  } catch {
    return null;
  }
}

/** The first job's suggested prompt for a starting point. */
export function suggestedPrompt(start: StartingPoint): string {
  if (start.kind === "repo")
    return `Clone ${repoUrl(start.repo) ?? start.repo} into /work, then give me a short tour: what it does, how it is laid out, and how to run it.`;
  if (start.kind === "example")
    return "Make a small example web app in /work that shows a to-do list, run it, and tell me how to open it.";
  return "Look around this space and tell me what you can do here, then suggest a first task.";
}

const CHOICES: { kind: StartingPoint["kind"]; label: string; line: string }[] = [
  { kind: "empty", label: "Empty", line: "Start with nothing and tell your agents what to do." },
  { kind: "repo", label: "Clone a GitHub repo", line: "Your first job clones it and shows you around." },
  { kind: "example", label: "Start from an example", line: "Your first job makes a small app you can open." },
];

export function StartingPoints({
  value,
  onChange,
  disabled = false,
}: {
  value: StartingPoint;
  onChange: (start: StartingPoint) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0" disabled={disabled}>
      <legend className="mb-2 text-ui font-medium text-ink-muted">Starting point</legend>
      <div className="grid gap-2 sm:grid-cols-3">
        {CHOICES.map((c) => (
          <label
            key={c.kind}
            className={`flex cursor-pointer flex-col gap-0.5 rounded-md border p-3 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-splash/40 ${
              value.kind === c.kind
                ? "border-splash bg-[color-mix(in_oklab,var(--color-splash)_8%,var(--color-sheet))]"
                : "border-line bg-sheet hover:bg-wash"
            }`}
          >
            <input
              type="radio"
              name="starting-point"
              className="sr-only"
              checked={value.kind === c.kind}
              onChange={() => onChange(c.kind === "repo" ? { kind: "repo", repo: "" } : { kind: c.kind })}
            />
            <span className="text-ui font-semibold text-ink">{c.label}</span>
            <span className="text-micro text-ink-muted">{c.line}</span>
          </label>
        ))}
      </div>
      {value.kind === "repo" ? (
        <label className="flex flex-col gap-1.5">
          <span className="text-ui font-medium text-ink-muted">Repository</span>
          <input
            className={field}
            value={value.repo}
            placeholder="owner/name or https://github.com/owner/name"
            onChange={(e) => onChange({ kind: "repo", repo: e.target.value })}
            aria-invalid={value.repo.trim() !== "" && repoUrl(value.repo) === null}
          />
          <span className="text-micro text-ink-subtle">
            A private repository needs GitHub connected, on the next page.
          </span>
        </label>
      ) : null}
    </fieldset>
  );
}
