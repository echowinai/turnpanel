import { type ActionId, type ActionParams, type AnyAction, actionLink } from "@turnpanel/api";

/** What the signed-in frame lends a handler: where it is, and the things only it can open. */
export interface ActionEnv {
  navigate(to: string): void;
  /** The space open in this window, which a space action without `spaceId` works in. */
  spaceId: string | undefined;
  openNewSpace(): void;
  showShortcuts(): void;
  toggleTheme(): void;
  toggleLeft?: (() => void) | undefined;
  directorVoice?: (() => void) | undefined;
  toggleRight(): void;
  /** The quick terminal; absent where the person gets none. */
  toggleTerminal?: (() => void) | undefined;
  /** Absent where there is no signing out (Personal on its own computer). */
  signOut?: (() => void) | undefined;
}

type Handler<Id extends ActionId> = (params: ActionParams<Id>, env: ActionEnv, action: AnyAction) => void;

/** A page action: go to its address in this window. */
const page = (params: Record<string, string | undefined>, env: ActionEnv, action: AnyAction) => {
  const link = actionLink(action, params as Record<string, string>, env.spaceId);
  if (link) env.navigate(link);
};

/**
 * The one place the UI says what each action does (actions.md section 2). Typed by the registry, so an action
 * without a handler here fails the typecheck.
 */
export const ACTION_HANDLERS: { [Id in ActionId]: Handler<Id> } = {
  "home.open": page,
  "spaces.new": (_p, env) => env.openNewSpace(),
  "settings.open": page,
  "people.invite": page,
  "people.open": page,
  "activity.all": page,
  "inbox.all": page,
  "setup.replay": page,
  "shortcuts.show": (_p, env) => env.showShortcuts(),
  "panel.toggle": (_p, env) => env.toggleLeft?.(),
  "recents.toggle": (_p, env) => env.toggleRight(),
  "terminal.toggle": (_p, env) => env.toggleTerminal?.(),
  "theme.toggle": (_p, env) => env.toggleTheme(),
  "session.signOut": (_p, env) => env.signOut?.(),
  "spaces.open": page,
  "jobs.new": page,
  "jobs.all": page,
  "jobs.open": page,
  "jobs.move": page,
  "jobs.browser": page,
  "apps.open": page,
  "files.open": page,
  "browser.open": page,
  "terminal.open": page,
  "memory.open": page,
  "skills.open": page,
  "automations.open": page,
  "automations.new": page,
  "inbox.open": page,
  "director.voice": (_p, env) => env.directorVoice?.(),
  "director.open": page,
  "activity.open": page,
  "ports.open": page,
  "spaces.settings": page,
  "integrations.open": page,
  "integrations.connect": page,
};

/** Runs a checked action's handler. */
export function runHandler(action: AnyAction, params: Record<string, string>, env: ActionEnv): void {
  (ACTION_HANDLERS[action.id as ActionId] as (p: unknown, e: ActionEnv, a: AnyAction) => void)(
    params,
    env,
    action,
  );
}
