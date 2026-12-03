import { useCallback, useEffect, useState } from "react";

interface InstallEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export type InstallState =
  /** Already running as an installed app, or the browser can't install. Show nothing. */
  | { kind: "none" }
  /** The browser offered an install: call `install()`. */
  | { kind: "prompt" }
  /** iOS Safari has no prompt; the person adds the page from the Share menu. */
  | { kind: "ios" };

export const isStandalone = (): boolean =>
  window.matchMedia?.("(display-mode: standalone)").matches === true ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true;

/** iPhone, iPad (which reports as a Mac with touch) and iPod. */
export const isIos = (): boolean =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/**
 * Install the app to the home screen or desktop (as v1's mobile page offered). Chrome and Edge fire
 * `beforeinstallprompt`, which is held until the person asks; iOS Safari gets written steps instead.
 */
export function useInstallPrompt(): { state: InstallState; install: () => Promise<void> } {
  const [event, setEvent] = useState<InstallEvent | null>(null);
  const [installed, setInstalled] = useState(false);
  useEffect(() => {
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setEvent(e as InstallEvent);
    };
    const onInstalled = () => {
      setEvent(null);
      setInstalled(true);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);
  const install = useCallback(async () => {
    if (!event) return;
    await event.prompt();
    await event.userChoice;
    setEvent(null);
  }, [event]);

  let state: InstallState = { kind: "none" };
  if (!installed && !isStandalone()) {
    if (event) state = { kind: "prompt" };
    else if (isIos()) state = { kind: "ios" };
  }
  return { state, install };
}
