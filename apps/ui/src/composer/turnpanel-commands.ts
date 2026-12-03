import { ACTIONS, type AnyAction, SETTINGS_PAGES } from "@turnpanel/api";
import type { ActionsApi } from "../actions/context";
import type { SlashCommand, SlashSuggestion } from "./slash";

/**
 * TurnPanel's own "/" commands (harnesses.md section 10, "TurnPanel commands"). The job's controls (model, permission
 * mode, compact, stop, archive, pin, rename, fork, usage) come from the page that shows the job; everything else is
 * the action registry (actions.md), so an action added there is a command here too, named after its id.
 */

/** What the job page lends the job's commands; a control left out isn't offered. */
export interface JobCommandControls {
  jobId: string;
  workdir?: string | undefined;
  turnActive: boolean;
  /** Changes the model, or the harness when the value names one (`/model codex`). */
  model?: { run(value: string): unknown; suggestions: SlashSuggestion[] } | undefined;
  permissions?: { run(mode: string): unknown; suggestions: SlashSuggestion[] } | undefined;
  compact?: (() => unknown) | undefined;
  stop?: (() => unknown) | undefined;
  archive?: (() => unknown) | undefined;
  pin?: { pinned: boolean; toggle(): unknown } | undefined;
  rename?: ((title: string) => unknown) | undefined;
  fork?: (() => unknown) | undefined;
  usage?: (() => unknown) | undefined;
}

/** The names some actions go by here; any other is named after its id (`memory.open` is `/memory`). */
const ACTION_NAMES: Record<string, string> = {
  "jobs.new": "new",
  "jobs.all": "jobs",
  "home.open": "home",
  "apps.open": "app",
  "settings.open": "settings",
  "spaces.settings": "space-settings",
  "shortcuts.show": "shortcuts",
  "people.invite": "invite",
  "theme.toggle": "theme",
  "integrations.connect": "connect",
};

/** Actions that make no sense typed in a composer: this window's frame, the session, another space or person. */
const NOT_COMMANDS = new Set([
  "session.signOut",
  "setup.replay",
  "panel.toggle",
  "recents.toggle",
  "terminal.toggle",
  "spaces.open",
  "people.open",
  "jobs.open",
  "activity.all",
  "inbox.all",
]);

const kebab = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();

/** An action's command name: `files.open` is `files`, `automations.new` is `new-automations`. */
export function actionCommandName(id: string): string {
  const named = ACTION_NAMES[id];
  if (named) return named;
  const [area = id, verb = ""] = id.split(".");
  return verb === "open" ? kebab(area) : `${kebab(verb)}-${kebab(area)}`;
}

const command = (
  name: string,
  description: string,
  run: SlashCommand["run"],
  extra: Partial<SlashCommand> = {},
): SlashCommand => ({ key: `turnpanel:${name}`, name, description, source: "turnpanel", run, ...extra });

/** Finds a suggestion by its value or label, ignoring case. */
export function pickSuggestion(list: readonly SlashSuggestion[], typed: string): SlashSuggestion | undefined {
  const q = typed.trim().toLowerCase();
  if (!q) return undefined;
  return (
    list.find((s) => s.value.toLowerCase() === q || s.label?.toLowerCase() === q) ??
    list.find((s) => s.value.toLowerCase().startsWith(q) || s.label?.toLowerCase().startsWith(q))
  );
}

export function turnPanelCommands(o: {
  actions: ActionsApi | null;
  job?: JobCommandControls | undefined;
  apps?: readonly { id: string; name: string }[] | undefined;
  /** Shows the whole menu again (`/help`). */
  openMenu: () => void;
}): SlashCommand[] {
  const { actions, job } = o;
  const out: SlashCommand[] = [];
  const can = (id: string, params: Record<string, string> = {}) => actions?.check(id, params).ok === true;
  const runAction = (id: string, params: Record<string, string> = {}) => {
    const verdict = actions?.run(id, params);
    if (verdict && !verdict.ok) throw new Error(verdict.reason);
  };
  const idle = job?.turnActive ? undefined : "Nothing is running.";

  if (can("jobs.new"))
    out.push(
      command(
        "new",
        "Start a new job, with what you type after it as its first message",
        (args) => runAction("jobs.new", args ? { prompt: args } : {}),
        { argumentHint: "[what to do]" },
      ),
    );
  if (job?.model)
    out.push(
      command("model", "Change this job's model, or move it to another harness", job.model.run, {
        argumentHint: "<model or harness>",
        suggestions: job.model.suggestions,
      }),
    );
  if (job?.permissions)
    out.push(
      command("permissions", "Change this job's permission mode", job.permissions.run, {
        argumentHint: "<mode>",
        suggestions: job.permissions.suggestions,
      }),
    );
  if (job?.compact)
    out.push(command("compact", "Compact this job's conversation to free up context", job.compact));
  if (job?.stop) out.push(command("stop", "Stop the running turn", job.stop, { disabled: idle }));
  if (job?.archive) out.push(command("archive", "Archive this job", job.archive));
  if (job?.pin)
    out.push(
      command(
        "pin",
        job.pin.pinned ? "Unpin this job" : "Pin this job to the top of your list",
        job.pin.toggle,
      ),
    );
  if (job?.rename) out.push(command("rename", "Rename this job", job.rename, { argumentHint: "<title>" }));
  if (job?.fork) out.push(command("fork", "Start a new job from this job's conversation so far", job.fork));
  if (can("files.open"))
    out.push(
      command("files", "Open the files of this job's folder", () =>
        runAction("files.open", job?.workdir ? { path: job.workdir } : {}),
      ),
    );
  if (job && can("jobs.browser", { jobId: job.jobId }))
    out.push(
      command("browser", "Open this job's browser", () => runAction("jobs.browser", { jobId: job.jobId })),
    );
  else if (can("browser.open"))
    out.push(command("browser", "Open the space's browser", () => runAction("browser.open")));
  if (can("apps.open"))
    out.push(
      command(
        "app",
        "Open one of the space's apps, or all of them",
        (args) => {
          const app = pickSuggestion(
            (o.apps ?? []).map((a) => ({ value: a.id, label: a.name })),
            args,
          );
          if (args && !app) throw new Error(`There's no app called "${args}" in this space.`);
          runAction("apps.open", app ? { appId: app.value } : {});
        },
        {
          argumentHint: "[name]",
          suggestions: (o.apps ?? []).map((a) => ({ value: a.name, label: a.name, description: undefined })),
        },
      ),
    );
  if (can("settings.open"))
    out.push(
      command(
        "settings",
        "Open settings, on a page",
        (args) => {
          const page = pickSuggestion(
            SETTINGS_PAGES.map((p) => ({ value: p })),
            args.replace(/\s+/g, "-"),
          );
          runAction("settings.open", page ? { section: page.value } : {});
        },
        { argumentHint: "[page]", suggestions: SETTINGS_PAGES.map((p) => ({ value: p })) },
      ),
    );
  if (job?.usage) out.push(command("usage", "Show what this job has used so far", job.usage));
  out.push(command("help", "Show every command", () => o.openMenu()));

  // The rest of the registry, as it grows.
  const taken = new Set(out.map((c) => c.name));
  const handled = new Set([
    "jobs.new",
    "files.open",
    "jobs.browser",
    "browser.open",
    "apps.open",
    "settings.open",
  ]);
  for (const a of ACTIONS as readonly AnyAction[]) {
    if (handled.has(a.id) || NOT_COMMANDS.has(a.id) || !can(a.id)) continue;
    const name = actionCommandName(a.id);
    if (taken.has(name)) continue;
    taken.add(name);
    out.push(command(name, a.description, () => runAction(a.id)));
  }
  return out;
}
