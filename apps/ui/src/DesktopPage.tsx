import {
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  ChatBubbleLeftRightIcon,
  ChevronDownIcon,
  ClipboardDocumentIcon,
  CursorArrowRaysIcon,
  GlobeAltIcon,
} from "@heroicons/react/24/outline";
import type { DesktopInput } from "@turnpanel/api";
import { decodeLiveFrame } from "@turnpanel/api/browser-live";
import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";
import { Link, Navigate } from "react-router";
import { useCan } from "./api/capabilities";
import { useStream, useTool, useToolMutation } from "./api/hooks";
import type { Channel } from "./api/stream";
import { useSession } from "./auth/session";
import { ServiceApproval } from "./automations/ServiceApproval";
import { LiveDecoder, webCodecs } from "./browser/frames";
import { DesktopJobChat, DesktopJobLink, useDesktopJob } from "./DesktopJob";
import { Button, IconButton } from "./design/button";
import { Outcome } from "./design/kit";
import { Tip } from "./design/tip";
import { desktopClipboard } from "./desktopClipboard";
import { useSpace } from "./spaces/SpaceLayout";
import { spacePath } from "./spaces/sections";
import { useAutoHideBar } from "./useAutoHideBar";

// Use the window manager binding in sway.conf so applications can prompt to save.
const closeWindow: DesktopInput = { action: "key", key: "q", mods: ["logo"] };
const names: Record<string, string> = {
  Enter: "Return",
  Backspace: "BackSpace",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  ArrowDown: "Down",
  PageUp: "Page_Up",
  PageDown: "Page_Down",
  " ": "space",
};
export function desktopKey(e: KeyboardEvent): DesktopInput | undefined {
  if (e.key === "F4" && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey)
    return e.repeat ? undefined : closeWindow;
  if (e.key.length === 1 && !e.altKey && !e.ctrlKey && !e.metaKey) return { action: "text", text: e.key };
  const mods: ("ctrl" | "shift" | "alt" | "logo")[] = [];
  if (e.ctrlKey || e.metaKey) mods.push("ctrl");
  if (e.shiftKey) mods.push("shift");
  if (e.altKey) mods.push("alt");
  if (["Meta", "Control", "Alt", "Shift", "Dead"].includes(e.key)) return;
  return { action: "key", key: names[e.key] ?? (e.key.length === 1 ? e.key.toLowerCase() : e.key), mods };
}
export function DesktopPage() {
  const space = useSpace();
  if (space.kind !== "regular") return <Navigate replace to={spacePath(space.id)} />;
  return <Display key={space.id} id={space.id} container={space.sandbox === "container"} />;
}
export function DesktopPreview({ id }: { id: string }) {
  return <Display id={id} container preview />;
}
function Display({ id, container, preview = false }: { id: string; container: boolean; preview?: boolean }) {
  const stream = useStream();
  const channel = useRef<Channel | null>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [video, setVideo] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const clipboard = useRef<ReturnType<typeof desktopClipboard> | null>(null);
  const screen = useRef<HTMLImageElement>(null);
  const [attempt, retry] = useState(0);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState("");
  const [state, set] = useState({ control: false, browser: false });
  const [busy, setBusy] = useState(false);
  const requested = useRef<DesktopInput[] | null>(null);
  const [full, setFull] = useState(false);
  useEffect(() => {
    const changed = () => setFull(document.fullscreenElement === panel.current);
    document.addEventListener("fullscreenchange", changed);
    return () => document.removeEventListener("fullscreenchange", changed);
  }, []);
  // Without a desktop the bar stays, so the way out is always in view.
  const { shown, reveal, screen: surface, bar } = useAutoHideBar(full, !connected);
  const [hidden, hide] = useState(document.hidden);
  useEffect(() => {
    const change = () => hide(document.hidden);
    document.addEventListener("visibilitychange", change);
    return () => document.removeEventListener("visibilitychange", change);
  }, []);
  useEffect(() => {
    if (!container || hidden || !stream) return;
    let url = "";
    setConnected(false);
    setError("");
    setBusy(false);
    requested.current = null;
    set({ control: false, browser: false });
    const image = screen.current;
    if (!image) return;
    const clip = preview ? null : desktopClipboard(image, (input) => channel.current?.input(input));
    clipboard.current = clip;
    let decoder: LiveDecoder | undefined;
    let attempted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let painted = false;
    const stopVideo = () => {
      clearTimeout(timer);
      decoder?.close();
      decoder = undefined;
      painted = false;
      setVideo(false);
    };
    const fallback = () => {
      stopVideo();
      sub.input({ action: "video", codec: "jpeg" });
    };
    const negotiate = () => {
      const codecs = webCodecs();
      if (attempted || !codecs) return;
      attempted = true;
      const ctx = canvas.current?.getContext("2d", { alpha: false });
      if (!ctx) return;
      decoder = new LiveDecoder({
        create: codecs.createDecoder,
        chunk: codecs.chunk,
        onPicture: (picture, _, seq) => {
          try {
            if (!decoder) return;
            ctx.drawImage(picture as unknown as CanvasImageSource, 0, 0, 1280, 800);
            if (!painted) {
              painted = true;
              setVideo(true);
            }
            clearTimeout(timer);
            timer = setTimeout(fallback, 4000);
            if (seq % 3 === 0) sub.input({ action: "ack", seq });
          } catch {
            fallback();
          } finally {
            picture.close();
          }
        },
        // The encoder repeats the headers and IDR every second. The watchdog
        // switches to JPEG if no independent frame can be decoded.
        needKeyframe: () => {},
      });
      timer = setTimeout(fallback, 4000);
      sub.input({ action: "video", codec: "h264" });
    };
    const sub = stream.open(`desktop:${id}`, {
      onEvent: (event) => {
        if (preview) return;
        if (event && typeof event === "object" && "clipboard" in event) {
          clip?.receive(event.clipboard);
          return;
        }
        const next = event as typeof state;
        clip?.control(next.control);
        set(next);
        const queued = requested.current;
        setBusy(!!queued && !next.control);
        if (queued && !next.control) reveal();
        requested.current = null;
        if (next.control) {
          screen.current?.focus();
          for (const input of queued ?? []) channel.current?.input(input);
        }
      },
      onBinary: (bytes, subId) => {
        const frame = decodeLiveFrame(bytes);
        if (!image || frame?.sub !== subId) return;
        if (frame.codec === "h264") {
          try {
            decoder?.push(frame);
          } catch {
            fallback();
          }
          return;
        }
        if (painted) stopVideo();
        negotiate();
        if (url) URL.revokeObjectURL(url);
        url = URL.createObjectURL(new Blob([new Uint8Array(frame.payload)], { type: "image/jpeg" }));
        image.src = url;
        setConnected(true);
      },
      onError: (_, message) => {
        clip?.control(false);
        stopVideo();
        setError(message);
        requested.current = null;
        setConnected(false);
        image?.removeAttribute("src");
      },
    });
    const stop = stream.onStatusChange((status) => {
      if (status !== "open") {
        clip?.control(false);
        stopVideo();
        attempted = false;
        requested.current = null;
        setConnected(false);
        image?.removeAttribute("src");
        set({ control: false, browser: false });
      }
    });
    channel.current = sub;
    return () => {
      clip?.close();
      clipboard.current = null;
      stop();
      stopVideo();
      sub.close();
      channel.current = null;
      image?.removeAttribute("src");
      if (url) URL.revokeObjectURL(url);
    };
  }, [container, id, stream, attempt, hidden, preview, reveal]);
  const send = (input: DesktopInput) => channel.current?.input(input);
  const take = () => {
    if (requested.current) return;
    requested.current = [];
    send({ action: "take" });
  };
  const release = () => {
    clipboard.current?.control(false);
    requested.current = null;
    send({ action: "release" });
  };
  const point = ({
    clientX,
    clientY,
    currentTarget,
  }: {
    clientX: number;
    clientY: number;
    currentTarget: HTMLImageElement;
  }) => {
    const box = currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1279, Math.floor(((clientX - box.left) * 1280) / box.width))),
      y: Math.max(0, Math.min(799, Math.floor(((clientY - box.top) * 800) / box.height))),
    };
  };
  const moveTime = useRef(0);
  const mouse = (action: "move" | "down" | "up", e: PointerEvent<HTMLImageElement>) => {
    if (!state.control && action !== "down" && !requested.current) return;
    if (action === "move") {
      if (e.timeStamp - moveTime.current < 32) return;
      moveTime.current = e.timeStamp;
    }
    if (action === "down") {
      e.currentTarget.focus();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      if (!state.control) take();
    }
    const input = { action, button: action === "move" ? 1 : e.button + 1, ...point(e) };
    const queue = requested.current;
    if (!queue) send(input);
    else if (action === "move" && queue.at(-1)?.action === "move") queue[queue.length - 1] = input;
    else if (queue.length < 32) queue.push(input);
    else release();
  };
  const activeJob = useDesktopJob(!preview && container && connected && !state.control ? id : null);
  const [chat, showChat] = useState(true);
  if (preview)
    return (
      <>
        <canvas
          ref={canvas}
          width={1280}
          height={800}
          className={video && connected ? "absolute inset-0 size-full" : "hidden"}
        />
        <img
          ref={screen}
          alt=""
          draggable={false}
          className={!video && connected ? "absolute inset-0 size-full" : "hidden"}
        />
        {!connected && (
          <span className="absolute inset-0 grid place-items-center text-micro text-ink-muted">
            {error ? "Open Desktop" : "Connecting…"}
          </span>
        )}
      </>
    );
  const fullLabel = full ? "Exit full screen" : "Full screen";
  const controlLabel = state.control ? "Release control" : "Take control";
  const toolSize = "!size-8 coarse:!size-11";
  return (
    <div
      ref={panel}
      {...surface}
      className={`flex h-full min-h-0 flex-col bg-sheet ${full ? "fixed inset-0 z-50" : ""}`}
    >
      {/* In full screen the bar floats over the desktop, so showing it never moves or resizes the display. */}
      <header
        {...bar}
        className={`flex shrink-0 items-center gap-1 border-b border-line ${
          full
            ? `absolute inset-x-0 top-0 z-10 bg-sheet pb-0.5 pl-[max(0.75rem,var(--safe-left,0px))] pr-[max(0.375rem,var(--safe-right,0px))] pt-[max(0.125rem,var(--safe-top,0px))] transition-opacity duration-[140ms] motion-reduce:transition-none ${shown ? "" : "pointer-events-none opacity-0"}`
            : "py-0.5 pl-3 pr-1.5"
        }`}
      >
        <h1 className="mr-auto min-w-0 truncate text-ui font-semibold">Desktop</h1>
        {activeJob && (
          <>
            <DesktopJobLink space={id} jobId={activeJob} />
            <IconButton
              label={chat ? "Hide job chat" : "Show job chat"}
              className={toolSize}
              onClick={() => showChat(!chat)}
            >
              <ChatBubbleLeftRightIcon className={`size-5 ${chat ? "text-primary" : ""}`} />
            </IconButton>
          </>
        )}
        {connected && busy && (
          <span role="status" className="min-w-0 truncate text-micro text-ink-muted">
            Another session has control.
          </span>
        )}
        <fieldset aria-label="Desktop controls" className="flex shrink-0 items-center gap-0.5">
          {connected && state.control && state.browser && (
            <Tip label="Open Chromium" side="bottom">
              <IconButton
                label="Open Chromium"
                className={toolSize}
                onClick={() => {
                  send({ action: "browser" });
                  screen.current?.focus();
                }}
              >
                <GlobeAltIcon className="size-5" aria-hidden="true" />
              </IconButton>
            </Tip>
          )}
          {connected && (
            <Tip label={state.control ? "Paste" : "Take control to paste"} side="bottom">
              <IconButton
                label="Paste"
                className={toolSize}
                aria-disabled={!state.control}
                onClick={() => {
                  if (state.control) void clipboard.current?.pasteFromDevice();
                }}
              >
                <ClipboardDocumentIcon
                  className={state.control ? "size-5" : "size-5 opacity-40"}
                  aria-hidden="true"
                />
              </IconButton>
            </Tip>
          )}
          <Tip label={fullLabel} side="bottom">
            <IconButton
              label={fullLabel}
              className={toolSize}
              aria-pressed={full}
              onClick={async () => {
                if (document.fullscreenElement === panel.current && document.fullscreenElement)
                  await document.exitFullscreen();
                else if (panel.current?.requestFullscreen) await panel.current.requestFullscreen();
                else setFull(!full);
                if (state.control) screen.current?.focus();
              }}
            >
              {full ? (
                <ArrowsPointingInIcon className="size-5" aria-hidden="true" />
              ) : (
                <ArrowsPointingOutIcon className="size-5" aria-hidden="true" />
              )}
            </IconButton>
          </Tip>
          {connected && (
            <Tip label={controlLabel} side="bottom">
              <IconButton
                label={controlLabel}
                aria-pressed={state.control}
                className={`${toolSize} ml-1 !text-splash-ink ${state.control ? "bg-splash/20" : ""}`}
                onClick={state.control ? release : take}
              >
                <CursorArrowRaysIcon className="size-5" aria-hidden="true" />
              </IconButton>
            </Tip>
          )}
        </fieldset>
      </header>
      {full && !shown && (
        <button
          type="button"
          aria-label="Show desktop controls"
          onClick={() => reveal()}
          className="absolute left-1/2 top-[var(--safe-top,0px)] z-10 hidden h-11 w-14 -translate-x-1/2 items-start justify-center any-pointer-coarse:flex"
        >
          <span className="flex h-5 w-12 items-center justify-center rounded-b-md border border-t-0 border-line bg-sheet/80 text-ink-muted">
            <ChevronDownIcon className="size-4" aria-hidden="true" />
          </span>
        </button>
      )}
      <div className="@container flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col @[52rem]:flex-row">
          <div className="flex min-h-0 min-w-0 flex-1 items-center justify-center bg-well relative [container-type:size]">
            {!connected && (
              <div className="max-w-md space-y-4 p-6 text-center text-ui text-ink-muted">
                {container && error ? (
                  <DesktopSetup error={error} reconnect={() => retry(attempt + 1)} />
                ) : (
                  <p role="status">
                    {container ? "Connecting to your desktop…" : "Desktop is available in container spaces."}
                  </p>
                )}
              </div>
            )}
            <canvas
              ref={canvas}
              width={1280}
              height={800}
              className={`pointer-events-none absolute aspect-[8/5] w-[min(100cqw,160cqh)] ${video && connected ? "" : "hidden"}`}
            />
            <img
              ref={screen}
              alt="Live desktop"
              draggable={false}
              tabIndex={state.control ? 0 : -1}
              className={`aspect-[8/5] w-[min(100cqw,160cqh)] select-none ${connected ? "" : "hidden"} touch-none ${video ? "opacity-0" : ""} cursor-default`}
              onContextMenu={(e) => e.preventDefault()}
              onPointerDown={(e) => mouse("down", e)}
              onPointerUp={(e) => mouse("up", e)}
              onPointerMove={(e) => mouse("move", e)}
              onPointerCancel={release}
              onWheel={(e) => {
                if (!state.control || !e.deltaY) return;
                const height = e.currentTarget.getBoundingClientRect().height;
                const scale = e.deltaMode === 2 ? 800 : e.deltaMode === 1 ? 40 : 800 / height;
                const distance = Math.min(1600, Math.abs(e.deltaY) * scale);
                send({ action: "scroll", button: e.deltaY > 0 ? 5 : 4, distance, ...point(e) });
              }}
              onKeyDown={(e) => {
                if (!state.control) return;
                if (clipboard.current?.key(e)) return;
                const input = desktopKey(e);
                if (input) {
                  e.preventDefault();
                  send(input);
                }
              }}
            />
          </div>
          {activeJob && chat && <DesktopJobChat key={activeJob} space={id} jobId={activeJob} />}
        </div>
      </div>
    </div>
  );
}

function DesktopSetup({ error, reconnect }: { error: string; reconnect: () => void }) {
  const space = useSpace();
  const id = space.id;
  const me = useSession().data;
  const can = useCan(space);
  const list = useTool(
    "services.list",
    {},
    {
      space: id,
      enabled: can("services.list"),
      refetchOnMount: "always",
      refetchInterval: (q) =>
        q.state.data?.items.some(
          (s) =>
            s.authorization.personId === me?.id &&
            s.name === `desktop-${s.runAs}` &&
            s.desired === "running" &&
            s.health !== "healthy" &&
            s.authorization.state === "member" &&
            s.status !== "failed",
        )
          ? 1500
          : 10000,
    },
  );
  const service = list.data?.items.find(
    (s) =>
      me &&
      s.authorization.personId === me.id &&
      s.createdBy.personId === me.id &&
      s.name === `desktop-${s.runAs}`,
  );
  const refresh = () => {
    void list.refetch();
  };
  const prepare = useToolMutation("desktop.prepare", { space: id, onSuccess: refresh });
  const start = useToolMutation("services.start", { space: id, onSuccess: refresh });
  const pending = service?.authorization.state === "pending";
  const stopped = service?.status === "stopped" || service?.status === "failed";
  const ready = service?.status === "running" && service.health === "healthy";
  const waiting = useRef(false);
  useEffect(() => {
    if (!ready && (service || prepare.isPending)) waiting.current = true;
    if (ready && waiting.current) {
      waiting.current = false;
      reconnect();
    }
  }, [ready, service, prepare.isPending, reconnect]);
  const message = !service
    ? list.isPending && can("services.list")
      ? "Checking your desktop…"
      : list.error
        ? error
        : (prepare.data?.next ??
          (can("desktop.prepare")
            ? "Install a private desktop in this space. Chromium is optional."
            : "You need Manage access to prepare a desktop."))
    : pending
      ? "Your desktop is installed. Review the service and allow it to run as you."
      : stopped
        ? service.statusReason || "Your desktop is stopped."
        : ready
          ? error
          : service.health === "unhealthy"
            ? "Desktop health check failed. Review the service logs."
            : "Waiting for the desktop to start…";
  return (
    <>
      <p role="status">{message}</p>
      <Outcome error={prepare.error ?? start.error ?? list.error} />
      <div className="flex flex-wrap items-center justify-center gap-4">
        {!service && list.isSuccess && can("desktop.prepare") && (
          <Button variant="primary" disabled={prepare.isPending} onClick={() => prepare.mutate({})}>
            {prepare.isPending ? "Preparing desktop…" : "Prepare desktop"}
          </Button>
        )}
        {service && pending && can("services.consent") && (
          <ServiceApproval spaceId={id} service={service} refresh={refresh} label="Review desktop access" />
        )}
        {service && !pending && stopped && can("services.start") && (
          <Button
            variant="primary"
            disabled={start.isPending}
            onClick={() => start.mutate({ id: service.id })}
          >
            Start desktop
          </Button>
        )}
        {service && (
          <Link className="underline" to={`/spaces/${id}/automations/services/${service.id}`}>
            Service details
          </Link>
        )}
        <Link className="underline" to={`/spaces/${id}/settings/runtime`}>
          Runtime
        </Link>
        {(!service || ready || list.isError || service.health === "unhealthy") && (
          <Button size="sm" onClick={reconnect}>
            Reconnect
          </Button>
        )}
      </div>
    </>
  );
}
