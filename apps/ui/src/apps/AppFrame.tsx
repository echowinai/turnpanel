import {
  ApiError,
  type AppOpen,
  accountChangedEvent,
  type SpaceAppsEvent,
  usageChangedEvent,
} from "@turnpanel/api";
import {
  type AppContext,
  type AppToHost,
  type EmbedBox,
  externalUrl,
  type GestureSides,
  type HostToApp,
  type Init,
  isEdgeGesture,
  isHello,
  isJobLink,
  isRelayedKey,
  isRelayedWheel,
  isSlot,
  isStaleBuild,
  isTyping,
  type JobLink,
  MAX_EMBEDS,
  type Mount,
  PROTOCOL_VERSION,
  parseAppMessage,
  type ShortcutKeys,
  type Visibility,
  type WheelRelay,
} from "@turnpanel/app-sdk/protocol";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useApi, useStreamTopic } from "../api/hooks";
import { Button } from "../design/button";
import { writeClipboard } from "../design/clipboard";
import { RELAYED_WHEEL_EVENT, type RelayedWheelDetail } from "../recents/page-nav";
import { openExternal } from "../shell/desktop";
import { type EdgeSwipeSides, forwardEdgeSwipe, watchEdgeSwipeSides } from "../shell/edge-swipe";
import { isMac, relayedChords, SHORTCUTS_CHANGED } from "../shell/shortcuts";
import { AppIcon } from "./AppIcon";
import { EmbeddedJobChat } from "./EmbeddedJobChat";
import { useAppReloads, useAppVisible } from "./warm";

/** A job's chat the app embeds (`job.embed`): which job, how, and where in the frame it is. */
interface Embed {
  jobId: string;
  readOnly: boolean;
  compact: boolean;
  /** The element's box and its visible part in the frame; null while it can't be seen. */
  box: EmbedBox | null;
  clip: EmbedBox | null;
}

/** Kept apart so the chat doesn't render again each time the app scrolls and its box moves. */
const EmbeddedChat = memo(EmbeddedJobChat);

type AppIdentity = Pick<AppOpen["app"], "name" | "iconUrl">;

export interface AppFrameProps {
  spaceId: string;
  appId: string;
  /** Manifest identity already available to the host, while the session is opening. */
  app?: AppIdentity | undefined;
  /** The person using the app; person-scope live events for anyone else are dropped. */
  personId: string;
  mount: Mount;
  theme: "light" | "dark";
  viewId?: string | null;
  props?: Record<string, unknown>;
  /** Live data for the space's apps (`space:<id>:apps`). */
  subscribe?(spaceId: string, listener: (event: SpaceAppsEvent) => void): () => void;
  /** The app asks to open one of its own views. */
  onNavigate?(view: string, props: Record<string, unknown> | undefined): void;
  onPresent?(): void;
  onExitPresent?(): void;
  onExportPdf?(): void;
  /**
   * The app asks to take the person to a job it started (`job.open`), already checked by the server. Without it
   * (an inline card, the building agent's preview) `job.open` answers `unavailable`.
   */
  onOpenJob?(jobId: string): void;
  /** The app couldn't be opened (the server refused or failed); the frame shows the error and a retry as well. */
  onOpenError?(message: string): void;
  /** Console output and errors from the app, for the building agent's preview. Warnings and errors also go to the server (apps.logs). */
  onLog?(level: "log" | "info" | "warn" | "error", text: string): void;
  /**
   * Whether the app can be seen; false while it is kept warm out of sight (warm.ts). Inside an `AppVisibility` that
   * hides it, it is hidden whatever this says.
   */
  visible?: boolean;
  className?: string;
}

/** The tallest an inline card grows (apps.md §2). */
export const INLINE_MAX_HEIGHT = 640;
const INLINE_MIN_HEIGHT = 120;
const LOG_FLUSH_MS = 1_000;
/**
 * A build that is gone again this soon after the frame reopened on its own isn't reopened again: the person gets a
 * message and a Reload button instead, so the frame can't loop.
 */
export const STALE_RELOAD_GUARD_MS = 15_000;
/**
 * How long an app may take to open (its session, its page and its first render) before the frame says so, with a
 * retry, instead of showing its loading state any longer.
 */
export const APP_LOAD_TIMEOUT_MS = 15_000;
export const APP_LOADER_DELAY_MS = 150;
/** How long the person must stop typing in the app before it reloads on a new build. */
export const TYPING_PAUSE_MS = 2_000;
/** One external link per click: the desktop shell's opener doesn't use up the click as a browser's new tab does. */
const LINK_GAP_MS = 1_000;

/**
 * Whether the person just clicked or pressed a key (in this page or in the app's frame, which passes its activation
 * up to its parents). Without the API (an old system web view) no link opens, rather than any.
 */
function userActivated(): boolean {
  return (navigator as { userActivation?: { isActive: boolean } }).userActivation?.isActive === true;
}

function errorBody(error: unknown): { code: string; message: string } {
  if (error instanceof ApiError) return { code: error.code, message: error.message };
  return { code: "internal", message: error instanceof Error ? error.message : "Something went wrong." };
}

/**
 * Hosts a built app in a sandboxed iframe and relays its bridge to the server (apps.md §2). The iframe has an
 * opaque origin: it can't reach this page, the network or storage. It can only post messages down a private
 * channel, and this component turns each into a call the server checks against the app's declared
 * capabilities and the person's own rights. The app session token never enters the iframe.
 */
export function AppFrame({
  spaceId,
  appId,
  app,
  personId,
  mount,
  theme,
  viewId = null,
  props = {},
  subscribe,
  onNavigate,
  onPresent,
  onExitPresent,
  onExportPdf,
  onOpenJob,
  onOpenError,
  onLog,
  visible: visibleProp = true,
  className = "",
}: AppFrameProps) {
  const api = useApi();
  const visible = useAppVisible() && visibleProp;
  // The person asked to reload it, from its menu: open it again.
  const reloads = useAppReloads(spaceId, appId);
  const frame = useRef<HTMLIFrameElement>(null);
  const port = useRef<MessagePort | null>(null);
  const open = useRef<AppOpen | null>(null);
  const topics = useRef(new Set<string>());
  // The context the app was last told, so an effect that re-runs with nothing changed says nothing.
  const told = useRef("");
  const [session, setSession] = useState<AppOpen | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The app's build was gone again right after it reopened on its own: say so, with a Reload button.
  const [stale, setStale] = useState(false);
  // When the frame last reopened on its own (a new build, or a gone one), for the loop guard.
  const autoReloadAt = useRef(Number.NEGATIVE_INFINITY);
  // When the person last typed in the app, and the reload held back until they pause.
  const typedAt = useRef(Number.NEGATIVE_INFINITY);
  const held = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shown = useRef(visible);
  shown.current = visible;
  const [attempt, setAttempt] = useState(0);
  // The app's first render is on screen; until then its loading state covers the frame, so it is never blank.
  const [rendered, setRendered] = useState(false);
  const [showLoader, setShowLoader] = useState(false);
  // It didn't open within APP_LOAD_TIMEOUT_MS: say so, with a retry.
  const [slow, setSlow] = useState(false);
  // A page built before it reported its first render (its hello has no `ready`) is shown once it has loaded.
  const pageLoaded = useRef(false);
  const showsOnLoad = useRef(false);
  const [height, setHeight] = useState(INLINE_MIN_HEIGHT);
  // Job chats the app embeds, by slot. The ref is what the message handler reads; the state draws them.
  const embedsRef = useRef(new Map<string, Embed>());
  const [embeds, setEmbeds] = useState(embedsRef.current);
  // Slots the app removed, so a check that answers late doesn't bring one back.
  const removed = useRef(new Set<string>());
  const changeEmbeds = useCallback((change: (next: Map<string, Embed>) => void) => {
    const next = new Map(embedsRef.current);
    change(next);
    embedsRef.current = next;
    setEmbeds(next);
  }, []);

  // Warnings and errors from the app, sent to the server in small batches.
  const logs = useRef<{ level: "warn" | "error"; source: "console" | "error"; message: string }[]>([]);
  const logTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastLink = useRef(0);
  const flushLogs = useCallback(() => {
    if (logTimer.current) clearTimeout(logTimer.current);
    logTimer.current = null;
    const entries = logs.current.splice(0, 50);
    const o = open.current;
    if (entries.length === 0 || !o) return;
    void api
      .postJson("/api/v1/app-bridge/log", { token: o.token, view: live.current.viewId, entries })
      .catch(() => {});
  }, [api]);

  // The latest callbacks and context, read from the message handler without re-binding it.
  const live = useRef({
    onNavigate,
    onPresent,
    onExitPresent,
    onExportPdf,
    onOpenJob,
    onLog,
    theme,
    mount,
    viewId,
    props,
    personId,
  });
  live.current = {
    onNavigate,
    onPresent,
    onExitPresent,
    onExportPdf,
    onOpenJob,
    onLog,
    theme,
    mount,
    viewId,
    props,
    personId,
  };

  // Read where the opening effect's own `live` flag shadows the ref above.
  const openErrorRef = useRef(onOpenError);
  openErrorRef.current = onOpenError;

  const contextFor = useCallback((o: AppOpen): AppContext => {
    const l = live.current;
    return {
      appId: o.context.appId,
      theme: l.theme,
      mount: l.mount,
      viewId: l.viewId,
      props: l.props,
      person: o.context.person,
      sdkVersion: o.context.sdkVersion,
    };
  }, []);

  // Open the app: a token for this person and this open, and where its page is.
  useEffect(() => {
    let live = true;
    let opened: AppOpen | undefined;
    let refresh: ReturnType<typeof setTimeout> | undefined;
    const openApp = async (): Promise<AppOpen> =>
      api.postJson<AppOpen>(
        `/api/v1/spaces/${encodeURIComponent(spaceId)}/apps/${encodeURIComponent(appId)}/session`,
        {},
      );
    const arm = (o: AppOpen) => {
      // A fresh token a minute before this one ends; the iframe never holds it, so it needn't reload.
      refresh = setTimeout(
        () => {
          openApp().then(
            (next) => {
              if (!live) return;
              void api.postJson("/api/v1/app-bridge/close", { token: o.token }).catch(() => {});
              open.current = next;
              opened = next;
              arm(next);
            },
            () => {},
          );
        },
        Math.max(1_000, o.expiresAt - Date.now() - 60_000),
      );
    };
    setSession(null);
    setError(null);
    setStale(false);
    setRendered(false);
    setShowLoader(false);
    setSlow(false);
    pageLoaded.current = false;
    showsOnLoad.current = false;
    const slowTimer = setTimeout(() => {
      if (live) setSlow(true);
    }, APP_LOAD_TIMEOUT_MS);
    openApp().then(
      (o) => {
        if (!live) {
          void api.postJson("/api/v1/app-bridge/close", { token: o.token }).catch(() => {});
          return;
        }
        opened = o;
        open.current = o;
        setSession(o);
        arm(o);
      },
      (e: unknown) => {
        if (!live) return;
        const message = errorBody(e).message;
        setError(message);
        openErrorRef.current?.(message);
      },
    );
    return () => {
      live = false;
      clearTimeout(slowTimer);
      if (refresh) clearTimeout(refresh);
      // Opening again is what a held reload was waiting to do.
      if (held.current) clearTimeout(held.current);
      held.current = null;
      flushLogs();
      open.current = null;
      if (opened) void api.postJson("/api/v1/app-bridge/close", { token: opened.token }).catch(() => {});
    };
  }, [api, spaceId, appId, attempt, reloads, flushLogs]);

  useEffect(() => {
    if (rendered || slow || error || stale) return;
    const timer = setTimeout(() => setShowLoader(true), APP_LOADER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [rendered, slow, error, stale, api, spaceId, appId, attempt, reloads]);

  // The handshake and the channel. A layout effect, so the listener is attached in the same commit that puts
  // the iframe in the page: a passive effect runs later, and a hello sent in between would go unanswered.
  useLayoutEffect(() => {
    if (!session) return;
    const answer = (p: MessagePort, message: HostToApp) => p.postMessage(message);

    const handle = async (p: MessagePort, m: AppToHost) => {
      const o = open.current;
      if (!o) return;
      switch (m.type) {
        case "call":
          try {
            const value = await api.postJson<unknown>("/api/v1/app-bridge/call", {
              token: o.token,
              tool: m.tool,
              args: m.args,
            });
            answer(p, { type: "response", id: m.id, ok: true, value });
          } catch (e) {
            answer(p, { type: "response", id: m.id, ok: false, error: errorBody(e) });
          }
          return;
        case "host":
          try {
            const value = await hostMethod(m);
            answer(p, { type: "response", id: m.id, ok: true, value: value ?? null });
          } catch (e) {
            answer(p, { type: "response", id: m.id, ok: false, error: errorBody(e) });
          }
          return;
        case "subscribe":
          if (o.topics.includes(m.topic)) topics.current.add(m.topic);
          return;
        case "unsubscribe":
          topics.current.delete(m.topic);
          return;
        case "resize":
          setHeight(Math.min(INLINE_MAX_HEIGHT, Math.max(INLINE_MIN_HEIGHT, Math.ceil(m.height))));
          return;
        case "log":
          live.current.onLog?.(m.level, m.text);
          // Warnings and errors are kept by the server so an agent can find out why an app broke (apps.logs).
          if (m.level === "warn" || m.level === "error") {
            logs.current.push({
              level: m.level,
              source: m.source === "error" ? "error" : "console",
              message: m.text,
            });
            if (logs.current.length >= 20) flushLogs();
            else logTimer.current ??= setTimeout(flushLogs, LOG_FLUSH_MS);
          }
          return;
        case "embed": {
          const e = embedsRef.current.get(m.slot);
          if (!e) return;
          changeEmbeds((next) => next.set(m.slot, { ...e, box: m.box, clip: m.clip }));
          return;
        }
        case "unembed":
          removed.current.add(m.slot);
          if (embedsRef.current.has(m.slot)) changeEmbeds((next) => next.delete(m.slot));
          return;
        case "ready":
          setRendered(true);
          return;
      }
    };

    const hostMethod = async (m: Extract<AppToHost, { type: "host" }>): Promise<unknown> => {
      const o = open.current;
      const a = (m.args ?? {}) as Record<string, unknown>;
      switch (m.method) {
        case "nav.open":
          if (typeof a.view !== "string") throw new ApiError("invalid_input", "nav.open needs a view id.");
          live.current.onNavigate?.(a.view, (a.props as Record<string, unknown> | undefined) ?? undefined);
          return;
        case "present":
          live.current.onPresent?.();
          return;
        case "exitPresent":
          live.current.onExitPresent?.();
          return;
        case "exportPdf":
          live.current.onExportPdf?.();
          return;
        case "clipboard.write":
          if (typeof a.text !== "string" || a.text.length > 1_000_000)
            throw new ApiError("invalid_input", "clipboard.write needs text.");
          await writeClipboard(a.text);
          return;
        case "link.open": {
          const url = externalUrl(a.url);
          if (!url) throw new ApiError("forbidden", "Apps can open https and http links only.");
          // Only from the person's click or key press in the app: activation in the frame reaches this page too.
          if (!userActivated())
            throw new ApiError("forbidden", "Links open only when the person clicks them.");
          const now = Date.now();
          if (now - lastLink.current < LINK_GAP_MS)
            throw new ApiError("forbidden", "Open one link per click.");
          lastLink.current = now;
          openExternal(url);
          return;
        }
        case "job.check":
        case "job.open": {
          const jobId = typeof a.jobId === "string" ? a.jobId : "";
          if (!o || !jobId || jobId.length > 64)
            throw new ApiError("invalid_input", `${m.method} needs the id of a job this app started.`);
          // The server decides: only a job whose origin is this app, for a person who may read it.
          const link = await api.postJson<JobLink>("/api/v1/app-bridge/job", { token: o.token, jobId });
          if (!isJobLink(link))
            throw new ApiError("internal", "TurnPanel didn't say whether that job exists.");
          if (m.method === "job.open" && link.state !== "missing") {
            const go = live.current.onOpenJob;
            if (!go)
              throw new ApiError("unavailable", "Jobs can't be opened from here. Open the app's page.");
            go(link.jobId);
          }
          return link;
        }
        case "job.embed": {
          const jobId = typeof a.jobId === "string" ? a.jobId : "";
          const slot = a.slot;
          if (!o || !jobId || jobId.length > 64 || !isSlot(slot))
            throw new ApiError("invalid_input", "job.embed needs the id of a job this app started.");
          if (live.current.mount === "print")
            throw new ApiError(
              "unavailable",
              "A job's chat can't be printed. Leave it out of the print view.",
            );
          if (!embedsRef.current.has(slot) && embedsRef.current.size >= MAX_EMBEDS)
            throw new ApiError("conflict", `An app can show at most ${MAX_EMBEDS} job chats at once.`);
          // The same rule as job.open: only a job whose origin is this app, for a person who may read it.
          const link = await api.postJson<JobLink>("/api/v1/app-bridge/job", {
            token: o.token,
            jobId,
            purpose: "embed",
          });
          if (!isJobLink(link))
            throw new ApiError("internal", "TurnPanel didn't say whether that job exists.");
          if (removed.current.has(slot)) return link;
          // A deleted job is drawn nowhere; the app says so in its own page.
          if (link.state === "missing") {
            if (embedsRef.current.has(slot)) changeEmbeds((next) => next.delete(slot));
            return link;
          }
          const before = embedsRef.current.get(slot);
          changeEmbeds((next) =>
            next.set(slot, {
              jobId: link.jobId,
              readOnly: a.readOnly === true,
              compact: a.compact === true,
              box: before?.jobId === link.jobId ? before.box : null,
              clip: before?.jobId === link.jobId ? before.clip : null,
            }),
          );
          return link;
        }
      }
    };

    const onWindowMessage = (event: MessageEvent) => {
      const target = frame.current?.contentWindow;
      // Only the iframe we made, and only its hello. Anything else is ignored.
      if (!target || event.source !== target || !isHello(event.data)) return;
      // A page that (re)loaded shows again once it has rendered.
      showsOnLoad.current = event.data.ready !== true;
      setRendered(showsOnLoad.current && pageLoaded.current);
      port.current?.close();
      topics.current.clear();
      // A page that (re)loaded embeds its chats again.
      removed.current.clear();
      if (embedsRef.current.size > 0) changeEmbeds((next) => next.clear());
      const channel = new MessageChannel();
      port.current = channel.port1;
      channel.port1.onmessage = (e: MessageEvent) => {
        const parsed = parseAppMessage(e.data);
        if (parsed && port.current === channel.port1) void handle(channel.port1, parsed);
      };
      const context = contextFor(session);
      told.current = JSON.stringify(context);
      const init: Init = { type: "tp:init", version: PROTOCOL_VERSION, context };
      // "*" is the only target an opaque origin has; the channel, not the origin, is what is private.
      target.postMessage(init, "*", [channel.port2]);
    };
    window.addEventListener("message", onWindowMessage);
    return () => {
      window.removeEventListener("message", onWindowMessage);
      port.current?.close();
      port.current = null;
      topics.current.clear();
    };
  }, [api, session, contextFor, flushLogs, changeEmbeds]);

  // Drawer swipes. A touch over the app never reaches this window, so the host's gesture script in the app's page
  // relays a sideways swipe the app doesn't take, from anywhere in it, and it goes on to the drawers in this window's
  // coordinates. The page is told which sides have a drawer, now, whenever that changes and whenever it (re)loads.
  const sides = useRef<EdgeSwipeSides>({ left: false, right: false });
  const tellSides = useCallback(() => {
    const message: GestureSides = { type: "tp:gesture-sides", ...sides.current };
    frame.current?.contentWindow?.postMessage(message, "*");
  }, []);
  useEffect(() => {
    if (!session) return;
    let relaying = false;
    const stop = watchEdgeSwipeSides((next) => {
      sides.current = next;
      tellSides();
    });
    const onGesture = (event: MessageEvent) => {
      const el = frame.current;
      if (!el?.contentWindow || event.source !== el.contentWindow || !isEdgeGesture(event.data)) return;
      const { phase, x, y } = event.data;
      relaying = phase === "start" || phase === "move";
      const box = el.getBoundingClientRect();
      forwardEdgeSwipe(phase, x + box.left, y + box.top);
    };
    window.addEventListener("message", onGesture);
    return () => {
      stop();
      window.removeEventListener("message", onGesture);
      // A swipe the frame was relaying when it went away must not leave a drawer half open.
      if (relaying) forwardEdgeSwipe("cancel", 0, 0);
    };
  }, [session, tellSides]);

  // Sideways trackpad swipes. A wheel event over the app never reaches this window, so in the right column the
  // host's gesture script relays them and each is fired again on the frame element, where the column's pages take
  // it as they would a wheel of their own (SidebarPages). Elsewhere the page is told not to relay.
  const tellWheel = useCallback(() => {
    const message: WheelRelay = { type: "tp:wheel-relay", on: mount === "sidebar" };
    frame.current?.contentWindow?.postMessage(message, "*");
  }, [mount]);
  useEffect(() => {
    if (!session) return;
    tellWheel();
    if (mount !== "sidebar") return;
    const onWheel = (event: MessageEvent) => {
      const el = frame.current;
      if (!el?.contentWindow || event.source !== el.contentWindow || !isRelayedWheel(event.data)) return;
      const { deltaX, deltaY, appScrolls } = event.data;
      const detail: RelayedWheelDetail = { deltaX, deltaY, appScrolls };
      el.dispatchEvent(new CustomEvent(RELAYED_WHEEL_EVENT, { bubbles: true, detail }));
    };
    window.addEventListener("message", onWheel);
    return () => window.removeEventListener("message", onWheel);
  }, [session, mount, tellWheel]);

  // Shortcuts. While focus is in the app a key press never reaches this window, so the host's key script in the
  // app's page relays TurnPanel's own chords (and nothing else), and each is pressed again here, on this window,
  // where the one shell key handler takes it as it would any other. The page is told the chords whenever it loads,
  // so a rebinding made since applies too.
  const tellKeys = useCallback(() => {
    const message: ShortcutKeys = { type: "tp:shortcut-keys", mac: isMac(), chords: relayedChords() };
    frame.current?.contentWindow?.postMessage(message, "*");
  }, []);
  useEffect(() => {
    if (!session) return;
    tellKeys();
    const onKey = (event: MessageEvent) => {
      const el = frame.current;
      if (!el?.contentWindow || event.source !== el.contentWindow || !isRelayedKey(event.data)) return;
      // Only while the person is actually in the app: a page can't fire shortcuts on its own from the background.
      if (document.activeElement !== el) return;
      const { key, code, metaKey, ctrlKey, altKey, shiftKey } = event.data;
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key, code, metaKey, ctrlKey, altKey, shiftKey, cancelable: true }),
      );
    };
    window.addEventListener("message", onKey);
    window.addEventListener(SHORTCUTS_CHANGED, tellKeys);
    return () => {
      window.removeEventListener("message", onKey);
      window.removeEventListener(SHORTCUTS_CHANGED, tellKeys);
    };
  }, [session, tellKeys]);

  // A new build (apps.md §2, "A version that is gone"). The app is opened again on it, once the person isn't typing
  // in it: while focus is in the shown frame and they typed in the last TYPING_PAUSE_MS, it waits for a pause. A
  // hidden app can't be typed in, so it reloads at once and is ready when shown.
  const reopenWhenIdle = useCallback(() => {
    if (held.current) return;
    const go = () => {
      held.current = null;
      const since = Date.now() - typedAt.current;
      const typing =
        shown.current &&
        frame.current !== null &&
        document.activeElement === frame.current &&
        since < TYPING_PAUSE_MS;
      if (typing) {
        held.current = setTimeout(go, TYPING_PAUSE_MS - since);
        return;
      }
      autoReloadAt.current = Date.now();
      setAttempt((n) => n + 1);
    };
    go();
  }, []);

  // The frame loaded an address whose build is gone (the app changed while it was open and the frame loaded again,
  // or a change event was missed): the server's stale page says so, and the app opens again on its current build.
  // Its old page is already gone, so there is nothing to wait for. Gone again right after, it stops and says so.
  // The host's key script also says when the person is typing, for the wait above.
  useEffect(() => {
    if (!session) return;
    const onMessage = (event: MessageEvent) => {
      const el = frame.current;
      if (!el?.contentWindow || event.source !== el.contentWindow) return;
      if (isTyping(event.data)) {
        typedAt.current = Date.now();
        return;
      }
      if (!isStaleBuild(event.data)) return;
      if (Date.now() - autoReloadAt.current < STALE_RELOAD_GUARD_MS) {
        setStale(true);
        return;
      }
      autoReloadAt.current = Date.now();
      setAttempt((n) => n + 1);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [session]);

  // Out of sight (kept warm, apps.md §2): the page is told, so the host's visibility relay pauses it, and anything
  // focused inside lets go, so keys can't reach a hidden app.
  const tellVisibility = useCallback(() => {
    const message: Visibility = { type: "tp:visibility", visible: shown.current };
    frame.current?.contentWindow?.postMessage(message, "*");
  }, []);
  useEffect(() => {
    if (!session) return;
    tellVisibility();
    if (!visible && frame.current && document.activeElement === frame.current) frame.current.blur();
  }, [session, visible, tellVisibility]);

  // Context changes (theme, view, props) go to the app on the channel.
  useEffect(() => {
    if (!session || !port.current) return;
    const context = contextFor(session);
    const json = JSON.stringify(context);
    if (json === told.current) return;
    told.current = json;
    port.current.postMessage({ type: "context", context } satisfies HostToApp);
  }, [session, contextFor, theme, mount, viewId, props]);

  // Account events are already viewer-filtered by the workspace stream. Forward only the
  // invalidation signal, and only to apps granted the corresponding live topic.
  useStreamTopic(
    session?.topics.includes("usage.changed") ? "workspace:accounts" : null,
    undefined,
    (raw) => {
      const parsed = usageChangedEvent.safeParse(raw);
      const account = accountChangedEvent.safeParse(raw);
      const topic = parsed.success ? "usage.changed" : account.success ? "account.changed" : null;
      if (topic && topics.current.has(topic) && session?.topics.includes(topic))
        port.current?.postMessage({ type: "event", topic, data: {} } satisfies HostToApp);
    },
  );

  // Live data, filtered by the app's grants and the person.
  useEffect(() => {
    if (!session || !subscribe) return;
    return subscribe(spaceId, (event) => {
      if (event.appId !== appId) return;
      // Reinstalled, updated or removed: open it again, on the new build (or to say it's gone).
      if (event.topic === "app.changed") {
        reopenWhenIdle();
        return;
      }
      if (event.personId && event.personId !== personId) return;
      if (!topics.current.has(event.topic)) return;
      port.current?.postMessage({ type: "event", topic: event.topic, data: event.data } satisfies HostToApp);
    });
  }, [session, subscribe, spaceId, appId, personId, reopenWhenIdle]);

  if (stale) {
    return (
      <div
        role="alert"
        className={`flex flex-col items-start gap-3 rounded-md bg-well p-4 text-ui ${className}`}
      >
        <p>This app was updated, but its new version didn't open. Reload it to try again.</p>
        <Button
          onClick={() => {
            autoReloadAt.current = Number.NEGATIVE_INFINITY;
            setAttempt((n) => n + 1);
          }}
        >
          Reload
        </Button>
      </div>
    );
  }

  if (error) {
    return (
      <div
        role="alert"
        className={`flex flex-col items-start gap-3 rounded-md bg-well p-4 text-ui ${className}`}
      >
        <p className="text-error-ink">This app didn't open. {error}</p>
        <Button onClick={() => setAttempt((n) => n + 1)}>Try again</Button>
      </div>
    );
  }
  const retry = () => setAttempt((n) => n + 1);
  const identity = session?.app ?? app;
  const shownEmbeds = [...embeds].filter(([, e]) => e.box && e.clip);
  return (
    <div
      className={`relative isolate w-full rounded-md bg-sheet ${mount === "inline" ? "" : "h-full"} ${className}`}
      style={mount === "inline" || !session ? { minHeight: INLINE_MIN_HEIGHT } : undefined}
    >
      {session ? (
        <iframe
          ref={frame}
          title={session.app.name}
          inert={!rendered}
          src={session.contentUrl}
          // No allow-same-origin: the page is an opaque origin and can't touch this one.
          // allow-forms lets an app's <form onSubmit> run; its page's policy (form-action 'none') still stops any send.
          sandbox="allow-scripts allow-forms"
          referrerPolicy="no-referrer"
          allow=""
          className={`block w-full rounded-md border-0 bg-sheet ${mount === "inline" ? "" : "h-full"} ${rendered ? "" : "opacity-0"}`}
          style={mount === "inline" ? { height } : undefined}
          onLoad={() => {
            pageLoaded.current = true;
            if (showsOnLoad.current) setRendered(true);
            tellSides();
            tellKeys();
            tellWheel();
            tellVisibility();
          }}
        />
      ) : null}
      {slow && !rendered ? (
        <SlowToOpen className="absolute inset-0 z-10" onRetry={retry} />
      ) : showLoader ? (
        <AppLoading app={identity} rendered={rendered} />
      ) : null}
      {embeds.size > 0 ? (
        // Drawn over the frame, where the app's element is, and clipped to it: the app can't draw over the chat or
        // read it. Hidden rather than removed while out of view, so scrolling back doesn't load it again.
        <div
          data-app-embeds
          className="pointer-events-none absolute inset-0 overflow-hidden rounded-md"
          hidden={!visible || shownEmbeds.length === 0}
          inert={!rendered}
          style={rendered ? undefined : { opacity: 0 }}
        >
          {[...embeds].map(([slot, e]) => (
            <div
              key={slot}
              data-app-embed={slot}
              className="pointer-events-auto absolute overflow-hidden"
              style={
                e.box && e.clip
                  ? { left: e.clip.x, top: e.clip.y, width: e.clip.width, height: e.clip.height }
                  : { display: "none" }
              }
            >
              <div
                className="absolute"
                style={
                  e.box && e.clip
                    ? {
                        left: e.box.x - e.clip.x,
                        top: e.box.y - e.clip.y,
                        width: e.box.width,
                        height: e.box.height,
                      }
                    : undefined
                }
              >
                <EmbeddedChat spaceId={spaceId} jobId={e.jobId} readOnly={e.readOnly} compact={e.compact} />
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The opaque surface fades away over the first rendered frame. */
function AppLoading({ app, rendered }: { app: AppIdentity | undefined; rendered: boolean }) {
  const name = app?.name ?? "App";
  return (
    <div
      role="status"
      aria-hidden={rendered || undefined}
      className={`absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 rounded-md bg-sheet px-3 text-center motion-safe:transition-opacity motion-safe:duration-200 ${rendered ? "pointer-events-none opacity-0" : ""}`}
    >
      <AppIcon
        name={name}
        iconUrl={app?.iconUrl}
        className="size-12 rounded-xl bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))]"
        letterClassName="font-display text-h2 font-semibold text-splash-ink"
      />
      <span className="max-w-full truncate font-display text-body font-semibold text-title-ink">
        <span className="sr-only">Opening </span>
        {name}
      </span>
      <span
        aria-hidden="true"
        className={`size-3 rounded-full border-2 border-current border-r-transparent text-ink-muted ${rendered ? "" : "motion-safe:animate-spin"}`}
      />
    </div>
  );
}

/** The app took longer than APP_LOAD_TIMEOUT_MS to open. */
function SlowToOpen({ className, onRetry }: { className: string; onRetry(): void }) {
  return (
    <div
      role="alert"
      className={`flex flex-col items-start gap-3 rounded-md bg-well p-4 text-ui ${className}`}
    >
      <p className="text-error-ink">
        This app is taking too long to open. Check the connection, then try again.
      </p>
      <Button onClick={onRetry}>Try again</Button>
    </div>
  );
}
