/**
 * The one place that knows about the desktop shell (apps/desktop/README.md). `window.__TAURI__` exists only
 * inside the shell, so everything here feature-detects and falls back: no folder picker in a browser (type a
 * path), Web Push for notifications, no dictation shortcut.
 */

export interface TauriGlobal {
  core: { invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> };
  event: {
    listen<T>(event: string, handler: (e: { payload: T }) => void): Promise<() => void>;
  };
}

/** The shell's global, or null in a browser. Exported for the window chrome only. */
export function tauri(): TauriGlobal | null {
  if (typeof window === "undefined") return null;
  const t = (window as unknown as { __TAURI__?: TauriGlobal }).__TAURI__;
  return t?.core && t.event ? t : null;
}

export const inDesktopShell = (): boolean => tauri() !== null;

/** Points the window at a workspace elsewhere (a team's server); the window leaves this page. */
export async function connectToWorkspace(url: string): Promise<void> {
  await tauri()?.core.invoke("open_workspace", { url });
}

/** The native folder picker, or null in a browser (the caller then shows a path field). */
export async function pickFolder(title?: string): Promise<string | null> {
  const t = tauri();
  if (!t) return null;
  return t.core.invoke<string | null>("pick_folder", title ? { title } : {});
}

/**
 * Opens a web address in a new tab, or inside the shell in the default browser: the system web view drops
 * `window.open`, so a call that isn't routed here does nothing in the app. Links with `target="_blank"` reach
 * the browser by themselves (the shell's opener plugin catches their click).
 */
export function openExternal(url: string): void {
  const t = tauri();
  if (t) void t.core.invoke("plugin:opener|open_url", { url }).catch(() => undefined);
  else window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * Opens the system emoji panel (macOS, Windows) over the focused field; true when it opened. False in a
 * browser (the web has no way to open it) and on Linux, where the caller shows its own picker.
 */
export async function showNativeEmojiPanel(): Promise<boolean> {
  const t = tauri();
  if (!t) return false;
  try {
    return await t.core.invoke<boolean>("show_emoji_panel");
  } catch {
    return false;
  }
}

/** A native notification inside the shell. Returns false in a browser, where Web Push does the job. */
export async function nativeNotify(title: string, body: string): Promise<boolean> {
  const t = tauri();
  if (!t) return false;
  await t.core.invoke("notify", { title, body });
  return true;
}

export async function setDictationShortcut(accelerator: string): Promise<boolean> {
  const t = tauri();
  if (!t) return false;
  await t.core.invoke("set_dictation_shortcut", { accelerator });
  return true;
}

/** Listens for the global dictation shortcut; returns the stop function (a no-op in a browser). */
export async function onDictation(handler: (state: "pressed" | "released") => void): Promise<() => void> {
  const t = tauri();
  if (!t) return () => {};
  return t.event.listen<{ state: "pressed" | "released" }>("turnpanel:dictation", (e) =>
    handler(e.payload.state),
  );
}

/** Listens for `turnpanel://` links that opened the app. */
export async function onLink(handler: (url: string) => void): Promise<() => void> {
  const t = tauri();
  if (!t) return () => {};
  return t.event.listen<{ url: string }>("turnpanel:link", (e) => handler(e.payload.url));
}

/** `turnpanel://spaces/spc_x/jobs` becomes `/spaces/spc_x/jobs`; anything else is refused. */
export function routeFromLink(url: string): string | null {
  const m = /^turnpanel:\/\/(.*)$/.exec(url);
  if (!m) return null;
  const path = `/${(m[1] ?? "").replace(/^\/+/, "")}`;
  return /^\/(spaces|workspace)(\/[A-Za-z0-9_.-]+)*$/.test(path.split("?")[0] ?? "") ? path : null;
}

/** The shell's own version and platform, or null in a browser (settings About). */
export async function shellInfo(): Promise<{ version: string; platform: string } | null> {
  const t = tauri();
  if (!t) return null;
  return t.core.invoke<{ version: string; platform: string }>("shell_info");
}

export type DesktopReleaseChannel = "stable" | "beta" | "nightly";

/** Asks the shell whether a newer version exists. Null: up to date, or not in the shell. Throws with the shell's words when updates aren't set up. */
export async function checkForUpdates(
  channel?: DesktopReleaseChannel,
): Promise<{ version: string; notes: string | null } | null> {
  const t = tauri();
  if (!t) return null;
  return channel
    ? t.core.invoke<{ version: string; notes: string | null } | null>("check_for_updates", { channel })
    : t.core.invoke<{ version: string; notes: string | null } | null>("check_for_updates");
}

/** The shell confirms natively, then downloads, installs and restarts. */
export async function installUpdate(channel?: DesktopReleaseChannel): Promise<void> {
  const t = tauri();
  if (!t) return;
  if (channel) await t.core.invoke("install_update", { channel });
  else await t.core.invoke("install_update");
}
