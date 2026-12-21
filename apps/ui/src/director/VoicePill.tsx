import {
  ChatBubbleLeftEllipsisIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  HandRaisedIcon,
  MicrophoneIcon,
  SpeakerWaveIcon,
  SpeakerXMarkIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import type { VoiceState } from "@turnpanel/api/voice-live";
import {
  type PointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { AgentOrb, type AgentOrbState } from "../composer/Orb";
import { IconButton } from "../design/button";
import type { VoiceClient, VoiceSnapshot } from "../voice/client";

/**
 * Director's voice layer (voice.md section 3): a floating pill the person can drag anywhere, which says what is
 * going on in itself, with the words in a tray it opens. The chat underneath keeps its full height.
 */

/** Where the pill sits, remembered per viewer; a convenience, so storage may fail quietly. */
const POSITION_KEY = "turnpanel.director.voice.position.v1";
const MARGIN = 12;
const PILL_WIDTH = 340;
/** The pill's one row: 36px controls inside 8px of padding. */
const PILL_HEIGHT = 52;

interface Position {
  x: number;
  y: number;
}

function loadPosition(): Position | null {
  try {
    const raw = window.localStorage.getItem(POSITION_KEY);
    const p = raw ? (JSON.parse(raw) as Position) : null;
    return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : null;
  } catch {
    return null;
  }
}

function savePosition(p: Position): void {
  try {
    window.localStorage.setItem(POSITION_KEY, JSON.stringify(p));
  } catch {
    // Without storage it starts under Director's header next time.
  }
}

/** Keeps the pill on screen, whatever the window did since. */
function clamp(p: Position, width: number, height: number): Position {
  const maxX = Math.max(MARGIN, window.innerWidth - width - MARGIN);
  const maxY = Math.max(MARGIN, window.innerHeight - height - MARGIN);
  return { x: Math.min(Math.max(MARGIN, p.x), maxX), y: Math.min(Math.max(MARGIN, p.y), maxY) };
}

/** Under Director's header, on the right: near the microphone that started it and away from the message box. */
function defaultPosition(): Position {
  return { x: window.innerWidth - PILL_WIDTH - MARGIN - 4, y: 108 };
}

/** The round controls on the pill. */
export const pillButton = "size-9 shrink-0 !rounded-full";

export function VoicePill({
  label,
  orb,
  level,
  title,
  tone = "ink",
  context,
  actions,
  children,
  tray,
  onEscape,
  reviewVisit,
}: {
  /** The region's accessible name. */
  label: string;
  orb: AgentOrbState;
  /** The microphone's loudness, for the orb to breathe on. */
  level?: number;
  title: string;
  tone?: "ink" | "error";
  /** The quieter second line: what is being said, or what to do next. */
  context: string;
  /** The round buttons at the end of the pill. */
  actions: ReactNode;
  /** Rows under the main one, inside the pill (an error, a question). */
  children?: ReactNode;
  /** A sheet that opens under the pill, or above it when the pill sits low on the screen. */
  tray?: ReactNode;
  reviewVisit?: number | undefined;
  onEscape?: () => void;
}) {
  const ref = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(PILL_HEIGHT);
  const [pos, setPos] = useState<Position>(() => loadPosition() ?? defaultPosition());
  const drag = useRef<{ dx: number; dy: number; id: number } | null>(null);

  useLayoutEffect(() => {
    if (reviewVisit)
      setPos((p) =>
        clamp(
          { ...p, y: 64 },
          ref.current?.offsetWidth ?? PILL_WIDTH,
          body.current?.offsetHeight ?? PILL_HEIGHT,
        ),
      );
  }, [reviewVisit]);

  // Stays on screen when the window changes.
  useEffect(() => {
    const keep = () => {
      const el = ref.current;
      const h = body.current?.offsetHeight || PILL_HEIGHT;
      setHeight(h);
      setPos((p) => clamp(p, el?.offsetWidth ?? PILL_WIDTH, h));
    };
    keep();
    window.addEventListener("resize", keep);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(keep) : null;
    if (body.current) observer?.observe(body.current);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", keep);
    };
  }, []);

  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    // Controls keep their clicks; anywhere else on the pill picks it up.
    if (e.button !== 0 || (e.target as HTMLElement).closest("button, select, textarea, input")) return;
    drag.current = { dx: e.clientX - pos.x, dy: e.clientY - pos.y, id: e.pointerId };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    const g = drag.current;
    if (!g || g.id !== e.pointerId) return;
    setPos(
      clamp({ x: e.clientX - g.dx, y: e.clientY - g.dy }, ref.current?.offsetWidth ?? PILL_WIDTH, height),
    );
  };
  const onPointerUp = (e: PointerEvent<HTMLElement>) => {
    if (drag.current?.id !== e.pointerId) return;
    drag.current = null;
    savePosition(pos);
  };

  const below = pos.y <= (window.innerHeight - height) / 2;
  const room = (below ? window.innerHeight - pos.y - height : pos.y) - MARGIN - 8;
  const sheet = tray ? (
    <div
      style={{ maxHeight: Math.max(0, room) }}
      className="flex flex-col overflow-y-auto rounded-md bg-sheet p-3 shadow-float"
    >
      {tray}
    </div>
  ) : null;

  return (
    <section
      ref={ref}
      onKeyDown={(event) => {
        if (onEscape && event.key === "Escape") {
          event.stopPropagation();
          onEscape();
        }
      }}
      aria-label={label}
      style={
        below
          ? { left: pos.x, top: pos.y, width: `min(${PILL_WIDTH}px, calc(100vw - ${MARGIN * 2}px))` }
          : {
              left: pos.x,
              bottom: `calc(100dvh - ${pos.y}px - ${height}px)`,
              width: `min(${PILL_WIDTH}px, calc(100vw - ${MARGIN * 2}px))`,
            }
      }
      className="fixed z-50 flex flex-col gap-2"
      data-voice-pill=""
    >
      {below ? null : sheet}
      <div
        ref={body}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        className="flex cursor-grab touch-none select-none flex-col gap-2 rounded-[28px] bg-sheet py-2 pr-2 pl-2.5 shadow-float active:cursor-grabbing"
      >
        <div className="flex items-center gap-2.5">
          <AgentOrb size={36} state={orb} {...(level === undefined ? {} : { level })} />
          <div className="flex min-w-0 flex-1 flex-col">
            <span
              className={`truncate text-ui font-medium ${tone === "error" ? "text-error-ink" : "text-ink"}`}
              role="status"
            >
              {title}
            </span>
            <span className="truncate text-micro text-ink-muted">{context}</span>
          </div>
          {actions}
        </div>
        {children}
      </div>
      {below ? sheet : null}
    </section>
  );
}

/** An error inside the pill, which the person can put away. */
export function PillError({ text, dismiss }: { text: string; dismiss?: () => void }) {
  return (
    <div className="flex items-start gap-2 px-1.5 pb-1">
      <p role="alert" className="flex-1 text-micro text-error-ink [overflow-wrap:anywhere]">
        {text}
      </p>
      {dismiss ? (
        <button type="button" className="text-micro text-ink-muted hover:text-ink" onClick={dismiss}>
          Dismiss
        </button>
      ) : null}
    </div>
  );
}

const STATE_LABEL: Record<VoiceState, string> = {
  starting: "Connecting",
  listening: "Listening",
  thinking: "Working on it",
  speaking: "Speaking",
  ended: "Ended",
};

const ORB: Record<VoiceState, AgentOrbState> = {
  starting: "connecting",
  listening: "listening",
  thinking: "working",
  speaking: "speaking",
  ended: "idle",
};

/** The microphone's level, at most once a frame. */
function useLevel(client: VoiceClient): number {
  const [level, setLevel] = useState(0);
  useEffect(() => {
    let frame: number | null = null;
    let latest = 0;
    const off = client.onLevel((l) => {
      latest = l;
      frame ??= requestAnimationFrame(() => {
        frame = null;
        setLevel(latest);
      });
    });
    return () => {
      off();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [client]);
  return level;
}

/** A live session with Director: the pill, with the last few lines in its tray. */
export function LiveVoicePill({
  client,
  snapshot,
  controls,
  reviews,
}: {
  client: VoiceClient;
  snapshot: VoiceSnapshot;
  controls?: ReactNode;
  reviews?: (review: () => void, compact: boolean) => ReactNode;
}) {
  const level = useLevel(client);
  const [visit, setVisit] = useState(0);
  const [compact, setCompact] = useState(false);
  const [trayOpen, setTrayOpen] = useState(false);
  const review = useCallback(() => {
    setTrayOpen(false);
    setCompact(true);
    setVisit((n) => n + 1);
  }, []);
  const trayId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const replies = snapshot.replies;
  useLayoutEffect(() => {
    if (trayOpen && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [trayOpen, replies]);
  const close = () => {
    setTrayOpen(false);
    toggle.current?.focus();
  };
  const [hidden, setHidden] = useState<string | null>(null);
  const state = snapshot.playing ? "speaking" : snapshot.state;
  const lines = snapshot.lines.slice(-4);
  const said = snapshot.partial?.text ?? lines.at(-1)?.text;
  const context = snapshot.muted
    ? "Microphone muted"
    : (said ?? (snapshot.playing ? "Microphone paused" : "Say what you need"));
  const error = snapshot.error && snapshot.error !== hidden ? snapshot.error : null;
  const words = lines.length > 0 || snapshot.partial !== null;

  return (
    <VoicePill
      label="Voice session"
      reviewVisit={visit}
      onEscape={trayOpen && controls ? close : undefined}
      orb={ORB[state]}
      level={level}
      title={
        snapshot.reconnecting
          ? "Reconnecting"
          : snapshot.muted && !snapshot.playing
            ? "Muted"
            : STATE_LABEL[state]
      }
      context={context}
      actions={
        <>
          {reviews ? (
            <IconButton
              label={compact ? "Expand voice controls" : "Minimize voice controls"}
              aria-expanded={!compact}
              className={pillButton}
              onClick={() => {
                setTrayOpen(false);
                setCompact(!compact);
              }}
            >
              {compact ? (
                <ChevronDownIcon aria-hidden className="size-5" />
              ) : (
                <ChevronUpIcon aria-hidden className="size-5" />
              )}
            </IconButton>
          ) : null}
          {!controls && words ? (
            <IconButton
              label={trayOpen ? "Hide what was said" : "Show what was said"}
              aria-expanded={trayOpen}
              onClick={() => setTrayOpen(!trayOpen)}
              className={pillButton}
            >
              <ChatBubbleLeftEllipsisIcon aria-hidden="true" className="size-5" />
            </IconButton>
          ) : null}
          {snapshot.playing || state === "speaking" ? (
            <IconButton label="Interrupt" onClick={() => client.interrupt()} className={pillButton}>
              <HandRaisedIcon aria-hidden="true" className="size-5" />
            </IconButton>
          ) : null}
          <span className="relative shrink-0">
            <IconButton
              label={
                controls
                  ? snapshot.muted
                    ? "Unmute microphone"
                    : "Mute microphone"
                  : snapshot.muted
                    ? "Unmute"
                    : "Mute"
              }
              aria-pressed={snapshot.muted}
              onClick={() => client.setMuted(!snapshot.muted)}
              className={pillButton}
            >
              <MicrophoneIcon aria-hidden="true" className={`size-5 ${snapshot.muted ? "opacity-40" : ""}`} />
            </IconButton>
            {snapshot.recording && !snapshot.reconnecting && !snapshot.muted ? (
              <span
                role="status"
                aria-label="Recording"
                className="thinking-dot pointer-events-none absolute top-1.5 right-1.5 size-2 rounded-full bg-error"
              />
            ) : null}
          </span>
          <IconButton label="End the voice session" onClick={() => void client.stop()} className={pillButton}>
            <XMarkIcon aria-hidden="true" className="size-5" />
          </IconButton>
        </>
      }
      tray={
        trayOpen && controls ? (
          <section
            id={trayId}
            aria-label="Director replies"
            className="flex min-h-0 flex-col gap-2 text-ui text-ink"
          >
            <div className="flex items-center justify-between">
              <h2 className="font-medium">Director replies</h2>
              <IconButton label="Close text view" className={pillButton} onClick={close}>
                <XMarkIcon aria-hidden className="size-5" />
              </IconButton>
            </div>
            {replies?.length ? (
              <ol
                ref={list}
                // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users scroll the bounded reply list.
                tabIndex={0}
                aria-label="Recent replies"
                className="max-h-[32dvh] overflow-y-auto overscroll-contain whitespace-pre-wrap [overflow-wrap:anywhere]"
              >
                {replies.map(({ messageId, text }) => (
                  <li key={messageId} className="py-2 first:pt-0 last:pb-0">
                    {text}
                  </li>
                ))}
              </ol>
            ) : (
              <p className="text-ink-muted">Director’s replies will appear here.</p>
            )}
          </section>
        ) : trayOpen && words ? (
          <ol className="flex flex-col gap-1.5 text-ui [overflow-wrap:anywhere]" aria-live="polite">
            {lines.map((line, i) => (
              <li
                key={`${i}-${line.text.slice(0, 12)}`}
                className={line.role === "user" ? "text-ink" : "text-ink-muted"}
              >
                {line.text}
              </li>
            ))}
            {snapshot.partial ? <li className="text-ink-subtle">{snapshot.partial.text}</li> : null}
          </ol>
        ) : null
      }
    >
      {controls && !compact ? (
        <div className="flex flex-col gap-1">
          <div className="mx-2 grid grid-cols-2 gap-2">
            <button
              type="button"
              ref={toggle}
              aria-expanded={trayOpen}
              aria-controls={trayOpen ? trayId : undefined}
              className="min-h-9 rounded-full bg-well text-ui font-medium text-ink hover:bg-wash aria-expanded:bg-wash coarse:min-h-11"
              onClick={() => setTrayOpen(!trayOpen)}
            >
              Text view
            </button>
            <button
              type="button"
              className="flex min-h-9 items-center justify-center gap-2 rounded-full bg-well text-ui text-ink hover:bg-wash coarse:min-h-11"
              aria-label={snapshot.speakerMuted ? "Unmute speaker" : "Mute speaker"}
              aria-pressed={!!snapshot.speakerMuted}
              onClick={() => client.setSpeakerMuted(!snapshot.speakerMuted)}
            >
              {snapshot.speakerMuted ? (
                <SpeakerXMarkIcon aria-hidden className="size-5" />
              ) : (
                <SpeakerWaveIcon aria-hidden className="size-5" />
              )}
              Speaker {snapshot.speakerMuted ? "off" : "on"}
            </button>
          </div>
          {controls}
        </div>
      ) : null}
      {reviews?.(review, compact)}
      {error ? <PillError text={error} dismiss={() => setHidden(error)} /> : null}
    </VoicePill>
  );
}

export function DirectorVoiceControls({
  alerts,
  toggle,
  review,
  navigate,
}: {
  alerts: boolean;
  toggle: () => void;
  review?: string | null;
  navigate: (path: string) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-1 border-t border-line px-2 pt-1 text-micro text-ink-muted">
      <button className="min-h-8 hover:text-ink" type="button" onClick={() => void navigate("/director")}>
        Open Director
      </button>
      <button type="button" aria-pressed={alerts} className="min-h-8 hover:text-ink" onClick={() => toggle()}>
        Alerts {alerts ? "on" : "off"}
      </button>
      {review ? (
        <button
          className="min-h-8 font-medium text-ink"
          type="button"
          onClick={() => void navigate(review ?? "/inbox")}
        >
          Open alert
        </button>
      ) : null}
    </div>
  );
}
