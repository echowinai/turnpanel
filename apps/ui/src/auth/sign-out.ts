import type { QueryClient } from "@tanstack/react-query";
import type { StreamClient } from "../api/stream";
import { forgetComposerDrafts } from "../composer/drafts";
import { clearWidgetCacheMemory } from "../recents/widget-cache";
import { clearSessionViews } from "./session";

/**
 * Signing out (identity.md section 4, ticket #213). After a deliberate sign-out the sign-in page is opened with this
 * marker, so an organization that signs in only with TurnPanel doesn't send the person straight back to TurnPanel,
 * whose own account session would sign them in again at once.
 */
export const SIGNED_OUT_PARAM = "signedOut";
export const SIGNED_OUT_PATH = `/sign-in?${SIGNED_OUT_PARAM}=1`;

/** The channel every tab of this organization's address listens on. */
const CHANNEL = "turnpanel.session";
const SIGNED_OUT = "signed-out";

/**
 * What this browser keeps for the person who was signed in and nobody else should find: unsent composer text,
 * Always allow confirmations, recent folders and slash commands, terminal tabs, and the widgets' last readings.
 * Device preferences (theme, zoom, shortcuts, audio devices, layout) stay.
 */
const EXACT_KEYS = ["turnpanel.drafts.composer", "turnpanel.alwaysAllowConfirmed", "tp.slash.recent"];
const KEY_PREFIXES = ["turnpanel.recent-folders.", "turnpanel.terminal.tabs."];
const PERSON_WIDGETS = /^turnpanel\.ui\.[^.]+\.widgets\./;

export function forgetPersonData(): void {
  forgetComposerDrafts();
  clearWidgetCacheMemory();
  let storage: Storage | undefined;
  try {
    storage = globalThis.localStorage;
  } catch {
    return;
  }
  if (!storage) return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key !== null) keys.push(key);
    }
    for (const key of keys) {
      if (EXACT_KEYS.includes(key) || KEY_PREFIXES.some((p) => key.startsWith(p)) || PERSON_WIDGETS.test(key))
        storage.removeItem(key);
    }
  } catch {
    // Storage blocked: there is nothing kept to forget.
  }
}

function channel(): BroadcastChannel | null {
  try {
    return typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL);
  } catch {
    return null;
  }
}

/** Tells this browser's other tabs that the person signed out here. */
export function announceSignOut(): void {
  const ch = channel();
  if (!ch) return;
  ch.postMessage({ type: SIGNED_OUT });
  ch.close();
}

/** Calls `onSignedOut` when another tab signs out. Returns the unsubscribe. */
export function onSignOutElsewhere(onSignedOut: () => void): () => void {
  const ch = channel();
  if (!ch) return () => {};
  ch.onmessage = (event: MessageEvent) => {
    if ((event.data as { type?: unknown } | null)?.type === SIGNED_OUT) onSignedOut();
  };
  return () => ch.close();
}

/**
 * Everything this tab held for the person: cached answers, retained thread and browser views, the authenticated
 * stream, and what `forgetPersonData` clears. Run once the server has ended the session, here or in another tab.
 */
export function endSessionHere(stream: StreamClient | null, queryClient: QueryClient): void {
  clearSessionViews(stream);
  forgetPersonData();
  queryClient.clear();
}
