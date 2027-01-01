import type { AnyTool } from "./tool.js";
import * as account from "./tools/account.js";
import * as accounts from "./tools/accounts.js";
import * as actions from "./tools/actions.js";
import * as agent from "./tools/agent.js";
import * as apps from "./tools/apps.js";
import * as automations from "./tools/automations.js";
import * as backups from "./tools/backups.js";
import * as backupsRestore from "./tools/backups-restore.js";
import * as browser from "./tools/browser.js";
import * as canvas from "./tools/canvas.js";
import * as director from "./tools/director.js";
import * as env from "./tools/env.js";
import * as extensions from "./tools/extensions.js";
import * as files from "./tools/files.js";
import * as github from "./tools/github.js";
import * as harnessSync from "./tools/harness-sync.js";
import * as harnesses from "./tools/harnesses.js";
import * as health from "./tools/health.js";
import * as importTools from "./tools/import.js";
import * as inboxTasks from "./tools/inbox-tasks.js";
import * as integrations from "./tools/integrations.js";
import * as jobs from "./tools/jobs.js";
import * as memory from "./tools/memory.js";
import * as migrations from "./tools/migrations.js";
import * as models from "./tools/models.js";
import * as move from "./tools/move.js";
import * as nodes from "./tools/nodes.js";
import * as notifications from "./tools/notifications.js";
import * as onboarding from "./tools/onboarding.js";
import * as outcomes from "./tools/outcomes.js";
import * as ports from "./tools/ports.js";
import * as preferences from "./tools/preferences.js";
import * as rail from "./tools/rail.js";
import * as requests from "./tools/requests.js";
import * as secrets from "./tools/secrets.js";
import * as services from "./tools/services.js";
import * as settings from "./tools/settings.js";
import * as skills from "./tools/skills.js";
import * as spaces from "./tools/spaces.js";
import * as state from "./tools/state.js";
import * as terminal from "./tools/terminal.js";
import * as ui from "./tools/ui.js";
import * as usage from "./tools/usage.js";
import * as voice from "./tools/voice.js";
import * as wakes from "./tools/wakes.js";
import * as web from "./tools/web.js";
import * as workspace from "./tools/workspace.js";

function collect(...modules: Record<string, unknown>[]): AnyTool[] {
  const tools: AnyTool[] = [];
  for (const mod of modules) {
    for (const value of Object.values(mod)) {
      if (value && typeof value === "object" && "name" in value && "exposure" in value && "input" in value) {
        tools.push(value as AnyTool);
      }
    }
  }
  return tools.sort((a, b) => a.name.localeCompare(b.name));
}

/** The single list of tools TurnPanel offers (api.md §5). Every surface is generated from it. */
export const TOOLS: readonly AnyTool[] = collect(
  spaces,
  usage,
  jobs,
  workspace,
  agent,
  secrets,
  memory,
  skills,
  files,
  github,
  account,
  accounts,
  actions,
  apps,
  automations,
  backups,
  backupsRestore,
  move,
  browser,
  canvas,
  director,
  env,
  extensions,
  harnesses,
  harnessSync,
  health,
  importTools,
  inboxTasks,
  integrations,
  migrations,
  models,
  nodes,
  notifications,
  onboarding,
  outcomes,
  ports,
  preferences,
  rail,
  requests,
  services,
  settings,
  state,
  terminal,
  ui,
  voice,
  wakes,
  web,
);

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

export function findTool(name: string): AnyTool | undefined {
  return BY_NAME.get(name);
}
