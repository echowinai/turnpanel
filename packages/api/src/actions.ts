import { z } from "zod";
import { idOf } from "./ids.js";
import type { AnyTool } from "./tool.js";
import { appsList } from "./tools/apps.js";
import { automationsCreate, automationsList } from "./tools/automations.js";
import { directorGet } from "./tools/director.js";
import { filesList } from "./tools/files.js";
import { integrationsCatalogue, integrationsList } from "./tools/integrations.js";
import { jobsGet, jobsList, jobsMove, jobsStart } from "./tools/jobs.js";
import { memoryList } from "./tools/memory.js";
import { portsList } from "./tools/ports.js";
import { settingsGet } from "./tools/settings.js";
import { skillsFind } from "./tools/skills.js";
import { spacesCreate, spacesGet } from "./tools/spaces.js";
import { terminalOpen } from "./tools/terminal.js";
import { activityList, peopleGet, peopleInvite } from "./tools/workspace.js";

/**
 * The action registry (actions.md): every place in TurnPanel a button can take a person to, and every dialog it
 * can open, under one stable id. The UI maps each id to a handler (apps/ui/src/actions), the command palette lists
 * them, an agent's `<action>` tag shows one as a button, and `actions.list` and `actions.run` offer them to jobs,
 * programs, apps and the CLI. Access is the broker's: an action names the registry tool a person must be allowed
 * to call for it to make sense, and nothing else.
 */

/** Organization settings pages (screens.md section 7), as `/settings/<page>` addresses them. */
export const SETTINGS_PAGES = [
  "usage",
  "profile",
  "notifications",
  "chat",
  "device",
  "shortcuts",
  "account",
  "remote",
  "organization",
  "signing-in",
  "people",
  "models",
  "keys",
  "email",
  "privacy",
  "updates",
  "backups",
  "move",
  "resources",
  "health",
  "developer",
  "audit",
  "director",
] as const;
export type SettingsPage = (typeof SETTINGS_PAGES)[number];

/** A space's settings pages (screens.md section 5), as `/spaces/<id>/settings/<page>` addresses them. */
export const SPACE_SETTINGS_PAGES = [
  "general",
  "people",
  "automations",
  "tools",
  "models",
  "runtime",
  "folders",
  "placement",
  "migrate",
  "network",
  "ports",
  "browser",
  "web",
  "integrations",
  "extensions",
  "keys",
  "danger",
] as const;
export type SpaceSettingsPage = (typeof SPACE_SETTINGS_PAGES)[number];

/** The memory page's tabs. */
export const MEMORY_TABS = ["memories", "archived", "settings"] as const;

/** Icon names the UI draws for actions (a small, fixed set, like a surface unit's icons). */
export const ACTION_ICONS = [
  "home",
  "space",
  "plus",
  "jobs",
  "job",
  "apps",
  "files",
  "browser",
  "terminal",
  "memory",
  "skills",
  "automations",
  "activity",
  "settings",
  "person",
  "people",
  "integrations",
  "keyboard",
  "ports",
  "inbox",
  "director",
] as const;
export type ActionIcon = (typeof ACTION_ICONS)[number];

const spaceId = idOf("space").describe(
  "The space. Leave it out in a job, or in the UI, for the current one.",
);
const inSpace = { spaceId: spaceId.optional() };

/** An action's params are flat strings, so they fit tag attributes and a link's query string. */
type Params = z.ZodObject<Record<string, z.ZodType<string | undefined>>>;

export interface ActionDefinition<P extends Params = Params, Id extends string = string> {
  /** `<area>.<verb>`, like a tool's name; stable once shipped. */
  id: Id;
  /** Short, for a button or a palette row. */
  label: string;
  /** One sentence for agents: what the person sees. */
  description: string;
  icon: ActionIcon;
  params: P;
  /** `navigate` goes to a page; `dialog` opens something over the current page. */
  kind: "navigate" | "dialog";
  /** It works inside one space: `spaceId` in its params, or the current space. */
  space: boolean;
  /**
   * The registry tool a person must be allowed to call (with `{}` as input) for the action to make sense. The
   * broker decides it, so a viewer is never offered "New job". Absent: anyone signed in.
   */
  needs?: AnyTool;
  /**
   * Agents, programs and apps may offer it (an `<action>` tag, `actions.run`). Actions that only change this
   * window (the theme, a side column) or end the session are the person's own, from the palette or a shortcut.
   */
  remote: boolean;
  /** The page it goes to. Absent for a dialog with no page of its own: its link is `/?action=<id>`. */
  path?: (params: z.infer<P>, spaceId: string) => string;
  /** Extra words the palette matches. */
  keywords?: string;
}

export type AnyAction = ActionDefinition<Params, string>;

function defineAction<const Id extends string, P extends Params>(
  def: ActionDefinition<P, Id>,
): ActionDefinition<P, Id> {
  if (!/^[a-z][a-zA-Z]*(\.[a-z][a-zA-Z]*)+$/.test(def.id)) {
    throw new Error(`Action id "${def.id}" must be <area>.<verb> in camelCase parts`);
  }
  if (def.space !== "spaceId" in def.params.shape) {
    throw new Error(`Action "${def.id}" must take spaceId exactly when it works in a space`);
  }
  return def;
}

const query = (pairs: Record<string, string | undefined>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(pairs)) if (v !== undefined && v !== "") q.set(k, v);
  const s = q.toString();
  return s ? `?${s}` : "";
};
const sp = (spaceId: string) => `/spaces/${spaceId}`;
const dirOf = (path: string) => path.replace(/\/[^/]*$/, "") || "/";

/** A Files deep link accepts a folder or an item whose type will be resolved on arrival. */
export function filesPageLink(spaceId: string, { path, file }: { path?: string; file?: string }): string {
  return `${sp(spaceId)}/files${file ? query({ path: path ?? dirOf(file), open: file }) : query({ path })}`;
}

const list = [
  // The organization.
  defineAction({
    id: "home.open",
    label: "Home",
    description: "Open TurnPanel's home page.",
    icon: "home",
    params: z.object({}),
    kind: "navigate",
    space: false,
    remote: true,
    path: () => "/",
  }),
  defineAction({
    id: "director.voice",
    label: "Talk to Director",
    description: "Start a hands-free conversation with Director.",
    icon: "director",
    params: z.object({}),
    kind: "dialog",
    space: false,
    needs: directorGet,
    remote: false,
    keywords: "voice microphone local speech",
  }),
  defineAction({
    id: "director.open",
    label: "Director",
    description: "Open the person's Director: their personal agent's conversation (director.md section 11).",
    icon: "director",
    params: z.object({}),
    kind: "navigate",
    space: false,
    needs: directorGet,
    remote: true,
    path: () => "/director",
  }),
  defineAction({
    id: "spaces.new",
    label: "New space",
    description: "Open the New space dialog, where the person names and creates a space.",
    icon: "plus",
    params: z.object({}),
    kind: "dialog",
    space: false,
    needs: spacesCreate,
    remote: true,
    keywords: "create add space",
  }),
  defineAction({
    id: "settings.open",
    label: "Settings",
    description: `Open organization Settings, on one page if given: ${SETTINGS_PAGES.join(", ")}.`,
    icon: "settings",
    params: z.object({ section: z.enum([...SETTINGS_PAGES, "github"]).optional() }),
    kind: "navigate",
    space: false,
    remote: true,
    path: (p) => (p.section ? `/settings/${p.section}` : "/settings"),
    keywords: "settings preferences organization",
  }),
  defineAction({
    id: "people.invite",
    label: "Invite someone",
    description: "Open Settings, People with the Invite dialog showing.",
    icon: "people",
    params: z.object({}),
    kind: "dialog",
    space: false,
    needs: peopleInvite,
    remote: true,
    path: () => "/settings/people?invite=1",
    keywords: "invite add person people member",
  }),
  defineAction({
    id: "people.open",
    label: "Profile",
    description: "Open a person's profile page.",
    icon: "person",
    params: z.object({ personId: idOf("person") }),
    kind: "navigate",
    space: false,
    needs: peopleGet,
    remote: true,
    path: (p) => `/people/${p.personId}`,
  }),
  defineAction({
    id: "activity.all",
    label: "Activity across spaces",
    description: "Open the activity of every space the person can see.",
    icon: "activity",
    params: z.object({}),
    kind: "navigate",
    space: false,
    remote: true,
    path: () => "/workspace/activity",
  }),
  defineAction({
    id: "inbox.all",
    label: "Inbox",
    description:
      "Open the person's inbox: their notifications across every space (notifications.md section 3a).",
    icon: "inbox",
    params: z.object({}),
    kind: "navigate",
    space: false,
    remote: true,
    path: () => "/inbox",
    keywords: "notifications alerts approvals unread",
  }),
  defineAction({
    id: "setup.replay",
    label: "Replay onboarding",
    description: "Walk the setup wizard again without changing or deleting anything.",
    icon: "settings",
    params: z.object({}),
    kind: "navigate",
    space: false,
    needs: settingsGet,
    remote: false,
    path: () => "/setup?replay=1",
    keywords: "setup wizard onboarding restart again",
  }),
  // This window only: the palette and shortcuts run these, agents never do.
  defineAction({
    id: "shortcuts.show",
    label: "Keyboard shortcuts",
    description: "Show the keyboard shortcuts.",
    icon: "keyboard",
    params: z.object({}),
    kind: "dialog",
    space: false,
    remote: true,
    keywords: "keys help",
  }),
  defineAction({
    id: "panel.toggle",
    label: "Toggle space panel",
    description: "Show or hide the space panel.",
    icon: "space",
    params: z.object({}),
    kind: "dialog",
    space: false,
    remote: false,
    keywords: "sidebar left hide show",
  }),
  defineAction({
    id: "recents.toggle",
    label: "Toggle recent jobs",
    description: "Show or hide the recent jobs column.",
    icon: "jobs",
    params: z.object({}),
    kind: "dialog",
    space: false,
    remote: false,
    keywords: "sidebar right hide show",
  }),
  defineAction({
    id: "terminal.toggle",
    label: "Open terminal",
    description: "Show or hide the quick terminal over the current space.",
    icon: "terminal",
    params: z.object({}),
    kind: "dialog",
    space: false,
    needs: terminalOpen,
    remote: false,
    keywords: "shell console command line quick",
  }),
  defineAction({
    id: "theme.toggle",
    label: "Switch theme",
    description: "Switch between the light and dark theme on this device.",
    icon: "settings",
    params: z.object({}),
    kind: "dialog",
    space: false,
    remote: false,
    keywords: "dark light appearance",
  }),
  defineAction({
    id: "session.signOut",
    label: "Sign out",
    description: "Sign out of TurnPanel in this browser.",
    icon: "person",
    params: z.object({}),
    kind: "dialog",
    space: false,
    remote: false,
  }),

  // Inside a space.
  defineAction({
    id: "spaces.open",
    label: "Open space",
    description: "Open a space, on its jobs.",
    icon: "space",
    params: z.object(inSpace),
    kind: "navigate",
    space: true,
    needs: spacesGet,
    remote: true,
    path: (_p, s) => `${sp(s)}/jobs`,
  }),
  defineAction({
    id: "jobs.new",
    label: "New job",
    description: "Open a new job in the space, with `prompt` as the composer's draft when given.",
    icon: "plus",
    params: z.object({ ...inSpace, prompt: z.string().max(2000).optional() }),
    kind: "navigate",
    space: true,
    needs: jobsStart,
    remote: true,
    path: (p, s) => `${sp(s)}/jobs/new${query({ prompt: p.prompt })}`,
    keywords: "start create job",
  }),
  defineAction({
    id: "jobs.all",
    label: "All jobs",
    description: "Open the full list of the space's jobs.",
    icon: "jobs",
    params: z.object(inSpace),
    kind: "navigate",
    space: true,
    needs: jobsList,
    remote: true,
    path: (_p, s) => `${sp(s)}/jobs/all`,
  }),
  defineAction({
    id: "jobs.open",
    label: "Open job",
    description: "Open a job's conversation.",
    icon: "job",
    params: z.object({ ...inSpace, jobId: idOf("job") }),
    kind: "navigate",
    space: true,
    needs: jobsGet,
    remote: true,
    path: (p, s) => `${sp(s)}/jobs/${p.jobId}`,
  }),
  defineAction({
    id: "jobs.move",
    label: "Move to space",
    description: "Choose another space for this job and its helpers.",
    icon: "job",
    params: z.object({ ...inSpace, jobId: idOf("job") }),
    kind: "dialog",
    space: true,
    needs: jobsMove,
    remote: true,
    path: (p, s) => `${sp(s)}/jobs/${p.jobId}?move=1`,
  }),
  defineAction({
    id: "jobs.browser",
    label: "Job's browser",
    description: "Open a job's browser full in the main area, on one tab if given.",
    icon: "browser",
    params: z.object({ ...inSpace, jobId: idOf("job"), tab: z.string().max(100).optional() }),
    kind: "navigate",
    space: true,
    needs: jobsGet,
    remote: true,
    path: (p, s) => `${sp(s)}/jobs/${p.jobId}/browser${query({ tab: p.tab })}`,
  }),
  defineAction({
    id: "apps.open",
    label: "Apps",
    description: "Open the space's apps, or one app's page when `appId` is given.",
    icon: "apps",
    params: z.object({ ...inSpace, appId: z.string().max(80).optional() }),
    kind: "navigate",
    space: true,
    needs: appsList,
    remote: true,
    path: (p, s) => (p.appId ? `${sp(s)}/apps/${encodeURIComponent(p.appId)}` : `${sp(s)}/apps`),
  }),
  defineAction({
    id: "files.open",
    label: "Files",
    description:
      "Open a folder in Files with `path`, or open a file or folder with `file` (a full path such as /work/report.pdf).",
    icon: "files",
    params: z.object({
      ...inSpace,
      path: z.string().max(1024).optional(),
      file: z.string().max(1024).optional(),
    }),
    kind: "navigate",
    space: true,
    needs: filesList,
    remote: true,
    path: (p, s) => filesPageLink(s, p),
  }),
  defineAction({
    id: "browser.open",
    label: "Browser",
    description: "Open the space's browser page, where the person watches and takes over its tabs.",
    icon: "browser",
    params: z.object(inSpace),
    kind: "navigate",
    space: true,
    needs: spacesGet,
    remote: true,
    path: (_p, s) => `${sp(s)}/browser`,
  }),
  defineAction({
    id: "terminal.open",
    label: "Terminal",
    description: "Open the space's terminal page.",
    icon: "terminal",
    params: z.object(inSpace),
    kind: "navigate",
    space: true,
    needs: terminalOpen,
    remote: true,
    path: (_p, s) => `${sp(s)}/terminal`,
    keywords: "shell console command line",
  }),
  defineAction({
    id: "memory.open",
    label: "Memory",
    description: `Open the space's memory, on a tab if given: ${MEMORY_TABS.join(", ")}.`,
    icon: "memory",
    params: z.object({ ...inSpace, tab: z.enum(MEMORY_TABS).optional() }),
    kind: "navigate",
    space: true,
    needs: memoryList,
    remote: true,
    path: (p, s) => `${sp(s)}/memory${query({ tab: p.tab })}`,
  }),
  defineAction({
    id: "skills.open",
    label: "Skills",
    description: "Open the space's skills.",
    icon: "skills",
    params: z.object(inSpace),
    kind: "navigate",
    space: true,
    needs: skillsFind,
    remote: true,
    path: (_p, s) => `${sp(s)}/skills`,
  }),
  defineAction({
    id: "automations.open",
    label: "Automations",
    description: "Open the space's automations, or one automation when `automationId` is given.",
    icon: "automations",
    params: z.object({ ...inSpace, automationId: idOf("automation").optional() }),
    kind: "navigate",
    space: true,
    needs: automationsList,
    remote: true,
    path: (p, s) => `${sp(s)}/automations${p.automationId ? `/${p.automationId}` : ""}`,
  }),
  defineAction({
    id: "automations.new",
    label: "New automation",
    description: "Open the form for a new automation in the space.",
    icon: "plus",
    params: z.object(inSpace),
    kind: "navigate",
    space: true,
    needs: automationsCreate,
    remote: true,
    path: (_p, s) => `${sp(s)}/automations/new`,
    keywords: "create schedule trigger",
  }),
  defineAction({
    id: "inbox.open",
    label: "Space inbox",
    description: "Open the space's inbox: the person's notifications about this space.",
    icon: "inbox",
    params: z.object(inSpace),
    kind: "navigate",
    space: true,
    remote: true,
    path: (_p, s) => `${sp(s)}/inbox`,
    keywords: "notifications alerts approvals unread",
  }),
  defineAction({
    id: "activity.open",
    label: "Activity",
    description: "Open the space's activity.",
    icon: "activity",
    params: z.object(inSpace),
    kind: "navigate",
    space: true,
    needs: activityList,
    remote: true,
    path: (_p, s) => `${sp(s)}/activity`,
  }),
  defineAction({
    id: "ports.open",
    label: "Ports",
    description:
      "Open the space's Ports: what listens in it and the person's forwards, with one forward's controls (sharing on the local network, a request to answer) in view when `port` is given.",
    icon: "ports",
    params: z.object({
      ...inSpace,
      port: z
        .string()
        .regex(/^\d{1,5}$/)
        .optional(),
    }),
    kind: "navigate",
    space: true,
    needs: portsList,
    remote: true,
    path: (p, s) => `${sp(s)}/settings/ports${query({ port: p.port })}`,
    keywords: "ports forward localhost lan network share",
  }),
  defineAction({
    id: "spaces.settings",
    label: "Space settings",
    description: `Open the space's settings, on one page if given: ${SPACE_SETTINGS_PAGES.join(", ")}.`,
    icon: "settings",
    params: z.object({ ...inSpace, section: z.enum(SPACE_SETTINGS_PAGES).optional() }),
    kind: "navigate",
    space: true,
    needs: spacesGet,
    remote: true,
    path: (p, s) => `${sp(s)}/settings${p.section ? `/${p.section}` : ""}`,
    keywords: "space settings",
  }),
  defineAction({
    id: "integrations.open",
    label: "Integrations",
    description: "Open the space's integrations, or one connection when `connectionId` is given.",
    icon: "integrations",
    params: z.object({ ...inSpace, connectionId: z.string().max(100).optional() }),
    kind: "navigate",
    space: true,
    needs: integrationsList,
    remote: true,
    path: (p, s) => `${sp(s)}/settings/integrations${query({ connection: p.connectionId })}`,
  }),
  defineAction({
    id: "integrations.connect",
    label: "Connect a service",
    description:
      'Open the form that connects a service to the space, for catalogue entry `service` when given (integrations_catalogue lists them), so the person types any key themselves. With `service` "custom" it opens the form for an MCP server added by hand, filled in with `url`, `transport`, `name`, `header` (the secret header, such as Authorization, whose value the person types) and `owner` when given.',
    icon: "integrations",
    params: z.object({
      ...inSpace,
      service: z.string().max(100).optional(),
      /** The rest fill in the custom server form (`service` "custom"); none of them is a secret. */
      url: z.string().url().max(2000).optional(),
      transport: z.enum(["http", "sse"]).optional(),
      name: z.string().max(128).optional(),
      header: z
        .string()
        .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/)
        .optional(),
      owner: z.enum(["space", "person"]).optional(),
    }),
    kind: "dialog",
    space: true,
    needs: integrationsCatalogue,
    remote: true,
    path: (p, s) =>
      `${sp(s)}/settings/integrations${
        p.service === "custom"
          ? query({
              view: "custom",
              url: p.url,
              transport: p.transport,
              name: p.name,
              header: p.header,
              owner: p.owner,
            })
          : query({ target: p.service })
      }`,
    keywords: "connect integration mcp service",
  }),
] as const;

type ActionList = typeof list;
export type ActionId = ActionList[number]["id"];
type ActionById<Id extends ActionId> = Extract<ActionList[number], { id: Id }>;
export type ActionParams<Id extends ActionId> = z.infer<ActionById<Id>["params"]>;

/** Every action, in the order the palette lists them. */
export const ACTIONS: readonly AnyAction[] = list as unknown as readonly AnyAction[];
export const ACTION_IDS: readonly ActionId[] = list.map((a) => a.id);

const BY_ID = new Map<string, AnyAction>(ACTIONS.map((a) => [a.id, a]));

export function findAction(id: string): AnyAction | undefined {
  return BY_ID.get(id);
}

export type ActionCheck =
  | { ok: true; action: AnyAction; params: Record<string, string> }
  | { ok: false; reason: string };

/** Whether an id names an action and its params fit; the reason is in words for a tooltip or an error. */
export function checkAction(id: string, params: unknown = {}): ActionCheck {
  const action = findAction(id);
  if (!action) return { ok: false, reason: `There is no action called ${id}.` };
  const parsed = action.params.strict().safeParse(params ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    return { ok: false, reason: `${action.label}: ${where}${issue?.message ?? "the params don't fit"}.` };
  }
  // The old organization-settings GitHub address is a space integration. Resolve the alias here so every
  // surface (including a job's actions.run) preserves its current space and uses the integration's access check.
  if (action.id === "settings.open" && "section" in parsed.data && parsed.data.section === "github") {
    const target = findAction("integrations.open");
    if (target) return { ok: true, action: target, params: {} };
  }
  return { ok: true, action, params: parsed.data as Record<string, string> };
}

/** The space an action works in: its own `spaceId`, else the current one. */
export function actionSpace(action: AnyAction, params: Record<string, string>, current?: string) {
  return action.space ? (params.spaceId ?? current) : undefined;
}

/**
 * The address that does the action when opened: its page, or `/?action=<id>` with the params for a dialog with
 * no page of its own (the UI runs it on arrival). Undefined when it works in a space and none is known.
 */
export function actionLink(
  action: AnyAction,
  params: Record<string, string>,
  current?: string,
): string | undefined {
  const space = actionSpace(action, params, current);
  if (action.space && !space) return undefined;
  if (action.path) return action.path(params, space ?? "");
  return `/${query({ action: action.id, ...params, ...(space ? { spaceId: space } : {}) })}`;
}

/** The params a link like `/?action=<id>&spaceId=…` carries back, for the UI to check and run. */
export function actionFromSearch(
  search: URLSearchParams,
): { id: string; params: Record<string, string> } | null {
  const id = search.get("action");
  if (!id) return null;
  const params: Record<string, string> = {};
  for (const [k, v] of search) if (k !== "action") params[k] = v;
  return { id, params };
}
