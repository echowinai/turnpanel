import type { Turnpanel } from "./client.js";

/** The connected client of the running app. Set by the runtime before the app renders. */
let current: Turnpanel | undefined;

export function setTurnpanel(client: Turnpanel): void {
  current = client;
}

export function getTurnpanel(): Turnpanel {
  if (!current) {
    throw new Error(
      "TurnPanel isn't connected yet. Components render after the host connects; don't call turnpanel at import time.",
    );
  }
  return current;
}

/**
 * Opens a web address outside TurnPanel, from a click or key press: a new tab in a browser, the default browser in
 * the desktop app or on a phone. Only `https:` and `http:` addresses. The same as `getTurnpanel().link.open(url)`.
 */
export function openExternal(url: string): Promise<void> {
  return getTurnpanel().link.open(url);
}
