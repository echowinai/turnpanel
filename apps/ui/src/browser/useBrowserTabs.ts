import type { Topic } from "@turnpanel/api";
import { type BrowserInput, type BrowserLiveState, browserLiveEvent } from "@turnpanel/api/browser-live";
import { useCallback, useEffect, useRef, useState } from "react";
import { useStream } from "../api/hooks";
import type { Channel } from "../api/stream";
import type { BrowserTab } from "./useBrowserLive";

/** The tabs a job has open: a tab's `owner` is the id of the job (or run) that opened it. */
export function tabsOfJob(state: Pick<BrowserLiveState, "tabs"> | null, jobId: string): BrowserTab[] {
  return (state?.tabs ?? []).filter((t) => t.owner === jobId);
}

/** The tab the job is acting in right now, or null when it isn't acting in the browser. */
export function workingTabId(state: BrowserLiveState | null, jobId: string): string | null {
  if (!state?.acting?.includes(jobId)) return null;
  const tabs = tabsOfJob(state, jobId);
  return (tabs.find((t) => t.active) ?? tabs.at(-1))?.tabId ?? null;
}

/**
 * Why a tab can't be closed from a list right now, or null when it can. The same rules as the browser's own
 * chrome (browser.md section 3): closing from a list borrows control for that one step.
 */
export function closeTabBlocked(state: BrowserLiveState | null): string | null {
  if (!state) return "The browser is connecting";
  if (state.status !== "running") return "The browser is off";
  if (!state.canControl) return "You can watch the browser but not use it in this space";
  if (state.controller) return "Someone has control of the browser";
  if (state.handoff) return "Take control in the browser first";
  return null;
}

export interface BrowserTabs {
  /** The newest state the server sent, or null before the first one (and while closed). */
  state: BrowserLiveState | null;
  /** Closes a tab: takes control for that one step and gives it straight back. */
  closeTab(tabId: string): void;
}

/**
 * The space's browser state without its picture: tabs, who owns them, who is acting, a waiting handoff.
 * For lists and chips that only need to know what is open. Closed while `enabled` is false.
 */
export function useBrowserTabs(spaceId: string, enabled: boolean): BrowserTabs {
  const stream = useStream();
  const [state, setState] = useState<BrowserLiveState | null>(null);
  const channel = useRef<Channel | null>(null);
  const topic = `browser:${spaceId}` as Topic;
  useEffect(() => {
    if (!stream || !enabled) return;
    const ch: Channel = stream.open(topic, {
      onEvent: (raw) => {
        const parsed = browserLiveEvent.safeParse(raw);
        if (!parsed.success || parsed.data.type !== "state") return;
        // This viewer draws nothing, so it asks for the cheaper JPEG pictures and ignores them.
        if (parsed.data.video === "h264") ch.input({ type: "video", codec: "jpeg" } satisfies BrowserInput);
        setState(parsed.data);
      },
      // Pictures arrive for every viewer and are never drawn here.
      onBinary: () => undefined,
    });
    channel.current = ch;
    return () => {
      channel.current = null;
      ch.close();
      setState(null);
    };
  }, [stream, topic, enabled]);
  const closeTab = useCallback((tabId: string) => {
    const ch = channel.current;
    if (!ch) return;
    ch.input({ type: "take" } satisfies BrowserInput);
    ch.input({ type: "close_tab", tabId } satisfies BrowserInput);
    ch.input({ type: "give_back" } satisfies BrowserInput);
  }, []);
  return { state: enabled ? state : null, closeTab };
}
