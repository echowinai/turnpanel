import type { BrowserInput, BrowserLiveState } from "@turnpanel/api/browser-live";
import { type RefObject, useCallback, useLayoutEffect, useRef, useState } from "react";
import { useStream, useStreamStatus } from "../api/hooks";
import type { StreamStatus } from "../api/stream";
import type { DecodedPicture, DecoderLike } from "./frames";
import { browserView } from "./warm-view";

/** The two WebCodecs pieces the view needs. Tests pass their own. */
export interface Codecs {
  createDecoder(output: (picture: DecodedPicture) => void, error: (e: unknown) => void): DecoderLike;
  chunk(init: { type: "key" | "delta"; timestamp: number; data: Uint8Array }): unknown;
}

export function webCodecs(): Codecs | null {
  if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") return null;
  return {
    createDecoder: (output, error) =>
      new VideoDecoder({
        output: (f) => output(f as unknown as DecodedPicture),
        error,
      }) as unknown as DecoderLike,
    chunk: (init) => new EncodedVideoChunk(init),
  };
}

export type BrowserTab = BrowserLiveState["tabs"][number];

/** One viewer's live connection to the space's browser: state, pictures on a canvas, and input up. */
export interface BrowserLive {
  state: BrowserLiveState | null;
  /** The newest notice or refusal from the server, cleared after a while. */
  notice: string | null;
  error?: string | null;
  retry?(): void;
  send(input: BrowserInput | { type: "keyframe" }): void;
  /** A picture has been drawn since the browser last (re)started. */
  seen: boolean;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  codecs: Codecs | null;
  /** The signed-in person has control. */
  mine: boolean;
  /** Someone else has control. */
  someoneElse: boolean;
  /** The tab being watched. */
  watched: BrowserTab | null;
  /**
   * Why the browser's chrome (address, back, forward, reload, new and close tab) can't be used now, or null when
   * it can: the person has control, or nobody does and they may take it (browser.md section 3).
   */
  chromeOff: string | null;
  /**
   * Does something with the browser's chrome. When nobody has control it takes control first, then acts; the
   * socket keeps the order, so the action is never ahead of the take.
   */
  act(...inputs: BrowserInput[]): void;
  /** The newest picture's size in the page's pixels, once one is drawn. */
  picture: { width: number; height: number } | null;
  /**
   * Opens an address in the watched tab, or in a new tab when there is none (the browser off, nothing open yet),
   * taking control first when nobody has it. This is what Enter in any address box does.
   */
  go(url: string): void;
  /** Takes control when the rules let the chrome act on its own (nobody has it, nobody is waited on, no job working). */
  takeIfFree(): boolean;
  /** The page's connection to the server; "reconnecting" means what is shown may be out of date. */
  connection: StreamStatus;
  /** The mouse pointer the page shows under the person's mouse (a CSS cursor keyword), while they have control. */
  cursor: string;
}

let defaultCodecs: Codecs | null | undefined;

/**
 * Subscribes to `browser:<spaceId>` (browser.md section 3): H.264 decoded with WebCodecs, or JPEG from the
 * Computer space or for a browser without WebCodecs, drawn onto the canvas the stage renders. Only the newest picture is ever drawn.
 */
export function useBrowserLive({
  spaceId,
  meId,
  codecs: given,
  enabled = true,
}: {
  spaceId: string;
  meId: string | undefined;
  codecs?: Codecs | null;
  /** False keeps the subscription closed (nothing to show yet), so an unwatched browser costs nothing. */
  enabled?: boolean;
}): BrowserLive {
  const [own] = useState(() => {
    if (defaultCodecs === undefined) defaultCodecs = webCodecs();
    return defaultCodecs;
  });
  const codecs = given === undefined ? own : given;
  const stream = useStream();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [, redraw] = useState(0);
  const view = stream && enabled ? browserView(stream, spaceId, meId, codecs) : null;
  useLayoutEffect(() => {
    if (!view || !canvasRef.current) return;
    return view.attach({ canvas: canvasRef.current, changed: () => redraw((n) => n + 1) });
  }, [view]);
  const send = useCallback((input: BrowserInput | { type: "keyframe" }) => view?.send(input), [view]);
  const state = view?.state ?? null;
  const notice = view?.notice ?? null;
  const cursor = view?.cursor ?? "default";
  const seen = view?.seen ?? false;
  const picture = seen && view ? { width: view.canvas.width, height: view.canvas.height } : null;
  const mine = state?.controller?.personId === meId && meId !== undefined;
  const someoneElse = state?.controller != null && !mine;
  const watched = state?.tabs.find((t) => t.tabId === state.watching) ?? null;
  const status = useStreamStatus();
  const connection = seen && !view?.live ? "reconnecting" : status;
  const chromeOff = connection === "reconnecting" ? "reconnecting" : chromeReason(state, mine, someoneElse);
  const act = useCallback(
    (...inputs: BrowserInput[]) => {
      if (chromeOff !== null) return;
      if (!mine) send({ type: "take" });
      for (const input of inputs) send(input);
    },
    [chromeOff, mine, send],
  );
  const watchedId = watched?.tabId;
  const go = useCallback(
    (url: string) => act(watchedId ? { type: "navigate", url } : { type: "new_tab", url }),
    [act, watchedId],
  );
  const takeIfFree = useCallback(() => {
    if (mine || chromeOff !== null) return false;
    send({ type: "take" });
    return true;
  }, [mine, chromeOff, send]);
  return {
    error: view?.error ?? null,
    retry: () => view?.retry(),
    go,
    takeIfFree,
    connection,
    state,
    notice,
    cursor,
    send,
    seen,
    canvasRef,
    codecs,
    mine,
    someoneElse,
    watched,
    picture,
    chromeOff,
    act,
  };
}

function chromeReason(state: BrowserLiveState | null, mine: boolean, someoneElse: boolean): string | null {
  if (mine) return null;
  if (!state) return "connecting";
  if (!state.canControl) return "you can watch the browser but not use it in this space";
  if (someoneElse) return "someone else has control";
  if (state.handoff) return "take control first";
  if ((state.acting?.length ?? 0) > 0) return "a job is working in the browser";
  return null;
}

/** The prefix of a tab a person opened from the Browser page: `person:<personId>`. */
const PERSON_OWNER = "person:";

/**
 * Names a tab's owner: "Opened by Sam" for a person (or "you"), the job's title for a job, else what
 * `jobTitle` gives or nothing.
 */
export function ownerLabel(
  owner: string,
  names: {
    meId?: string | undefined;
    nameOf?: ((id: string) => string | undefined) | undefined;
    jobTitle?: ((id: string) => string | undefined) | undefined;
  },
): string | undefined {
  if (owner.startsWith(PERSON_OWNER)) {
    const id = owner.slice(PERSON_OWNER.length);
    return `Opened by ${id === names.meId ? "you" : (names.nameOf?.(id) ?? "someone")}`;
  }
  return names.jobTitle?.(owner);
}

/** A tab's name: its title, else its host, else its address. */
export function tabLabel(t: Pick<BrowserTab, "title" | "url">): string {
  if (!t.url || t.url === "about:blank") return "New tab";
  if (t.title) return t.title;
  try {
    return new URL(t.url).hostname || t.url;
  } catch {
    return t.url || "Blank page";
  }
}
