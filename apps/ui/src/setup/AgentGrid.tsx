import { CheckIcon } from "@heroicons/react/20/solid";
import { HARNESS_CATALOGUE } from "@turnpanel/api";
import { HarnessLogo } from "../harnesses/HarnessLogo";

/** One plain line per coding agent: who makes it and how its sign-in works. */
export const AGENT_LINES: Record<string, string> = {
  pi: "TurnPanel's own agent. It works with any model you add.",
  "claude-code": "Anthropic's agent. Sign in with your Claude account.",
  codex: "OpenAI's agent. Sign in with ChatGPT or an API key.",
  cursor: "Cursor's agent. Sign in with your Cursor account.",
  opencode: "An open-source agent that works with many model providers.",
  grok: "xAI's agent. Sign in with your Grok account.",
  antigravity: "Google's agent. Sign in with your Google account, such as Google AI Pro.",
};

/** The agents a person can pick: everything TurnPanel can run except pi, which is always there. */
export const PICKABLE = HARNESS_CATALOGUE.filter((h) => h.id !== "pi");

/**
 * "Which coding agents do you use?" (screens.md section 3.1, step 3): a card per agent with its mark and one line,
 * pi first and always on. The others start unselected. Cards are checkboxes, so the whole card is the target.
 */
export function AgentGrid({
  picked,
  onChange,
  disabled = false,
}: {
  picked: readonly string[];
  onChange: (ids: string[]) => void;
  disabled?: boolean;
}) {
  const toggle = (id: string, on: boolean) => onChange(on ? [...picked, id] : picked.filter((x) => x !== id));
  return (
    <fieldset className="grid min-w-0 grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-3" disabled={disabled}>
      <legend className="sr-only">Agents</legend>
      <div className="flex min-w-0 items-start gap-3 rounded-md border border-line bg-well p-3 sm:col-span-2 xl:col-span-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-sm bg-sheet text-ink">
          <HarnessLogo id="pi" label="pi" className="size-5" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex flex-wrap items-center gap-x-2 text-body font-semibold text-ink">
            pi
            <span className="inline-flex items-center gap-1 rounded-full bg-accent/20 px-2 py-0.5 text-micro font-medium text-accent-deep">
              <CheckIcon aria-hidden="true" className="size-3.5" />
              Built in, needs a model
            </span>
          </span>
          <span className="text-ui text-ink-muted">{AGENT_LINES.pi}</span>
        </span>
      </div>
      {PICKABLE.map((h) => {
        const on = picked.includes(h.id);
        return (
          <label
            key={h.id}
            className={`group relative flex min-w-0 cursor-pointer items-start gap-3 rounded-md border p-3 transition-colors duration-[140ms] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-splash/40 ${
              on
                ? "border-splash bg-[color-mix(in_oklab,var(--color-splash)_8%,var(--color-sheet))]"
                : "border-line bg-sheet hover:bg-wash"
            }`}
          >
            <input
              type="checkbox"
              className="peer sr-only"
              checked={on}
              onChange={(e) => toggle(h.id, e.target.checked)}
            />
            <span
              className={`grid size-10 shrink-0 place-items-center rounded-sm transition-colors duration-[140ms] ${
                on ? "bg-splash/12 text-splash-ink" : "bg-well text-ink"
              }`}
            >
              <HarnessLogo id={h.id} label={h.label} className="size-5" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5 pr-6">
              <span className="text-body font-semibold text-ink">{h.label}</span>
              <span className="text-ui text-ink-muted">{AGENT_LINES[h.id] ?? ""}</span>
            </span>
            <span
              aria-hidden="true"
              className={`absolute right-3 top-3 grid size-5 place-items-center rounded-full transition-[background-color,transform] duration-[140ms] ${
                on
                  ? "scale-100 bg-primary text-primary-content"
                  : "scale-90 border-[1.5px] border-ink-subtle/45"
              }`}
            >
              {on ? <CheckIcon className="size-3.5" /> : null}
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}
