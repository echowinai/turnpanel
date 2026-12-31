import {
  ArrowUpRightIcon,
  ChatBubbleLeftRightIcon,
  ComputerDesktopIcon,
  MinusIcon,
} from "@heroicons/react/24/outline";
import { desktopJobEvent } from "@turnpanel/api";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useStream } from "./api/hooks";
import { useSession } from "./auth/session";
import type { TranscriptStore } from "./jobs/transcript";
import { useJobTranscript, useStreamedText } from "./jobs/useJobTranscript";
import { spacePath } from "./spaces/sections";

const Preview = lazy(() => import("./DesktopPage").then((m) => ({ default: m.DesktopPreview })));

export function useDesktopJob(space: string | null) {
  const stream = useStream();
  const [active, setActive] = useState<{ space: string; jobId: string | null } | null>(null);
  useEffect(() => {
    setActive(null);
    if (!space || !stream) return;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    const subscribe = () =>
      stream.open(`desktop-job:${space}`, {
        onEvent(value) {
          delay = 1000;
          const event = desktopJobEvent.safeParse(value);
          setActive(event.success ? { space, jobId: event.data.jobId } : null);
        },
        onBinary() {},
        onError(code) {
          setActive(null);
          // The node link can drop while the browser socket stays connected.
          if (code !== "unavailable") return;
          retry = setTimeout(() => {
            channel = subscribe();
          }, delay);
          delay = Math.min(delay * 2, 15000);
        },
      });
    let channel = subscribe();
    const stop = stream.onStatusChange((status) => {
      if (status !== "open") setActive(null);
    });
    return () => {
      stop();
      clearTimeout(retry);
      channel.close();
    };
  }, [space, stream]);
  return active?.space === space ? active.jobId : null;
}

export function JobDesktopPreview({ space, jobId }: { space: string; jobId: string }) {
  const active = useDesktopJob(space);
  const [small, minimize] = useState(false);
  if (active !== jobId) return null;
  return (
    <aside
      aria-label="Desktop preview"
      className="absolute bottom-full right-3 z-30 mb-2 overflow-hidden rounded-xl border border-line bg-sheet shadow-float"
    >
      <Link
        to={spacePath(space, "desktop")}
        aria-label="Open live desktop"
        className="block hover:text-primary focus-visible:outline-offset-[-3px]"
      >
        <span className="flex h-9 items-center gap-1.5 pl-3 pr-12 text-micro font-semibold coarse:h-11">
          <span className="size-2 rounded-full bg-primary" />
          Desktop
          <ArrowUpRightIcon className="size-3.5 text-ink-muted" />
        </span>
        {!small && (
          <span className="relative block aspect-[8/5] w-[min(15rem,42vw,36dvh)] min-w-full bg-well">
            <Suspense fallback={null}>
              <Preview id={space} />
            </Suspense>
          </span>
        )}
      </Link>
      <button
        type="button"
        aria-label={small ? "Expand desktop preview" : "Minimize desktop preview"}
        onClick={() => minimize(!small)}
        className="absolute right-0 top-0 grid size-9 place-items-center text-ink-muted hover:text-ink coarse:size-11"
      >
        {small ? <ComputerDesktopIcon className="size-4" /> : <MinusIcon className="size-4" />}
      </button>
    </aside>
  );
}

export function DesktopJobLink({ space, jobId }: { space: string; jobId: string }) {
  return (
    <Link
      to={`${spacePath(space)}/${jobId}`}
      aria-label="Open controlling job"
      className="inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-full bg-primary/10 px-2.5 text-micro font-semibold text-primary hover:bg-primary/20 coarse:min-h-11"
    >
      <span className="size-1.5 rounded-full bg-primary" />
      Job
      <ArrowUpRightIcon className="size-3.5" />
    </Link>
  );
}

function Reply({ store, id }: { store: TranscriptStore; id: string }) {
  const text = useStreamedText(store, `a:${id}`);
  return text.trim() ? (
    <p className="whitespace-pre-wrap break-words border-l-2 border-primary/40 pl-3">{text}</p>
  ) : null;
}

export function DesktopJobChat({ space, jobId }: { space: string; jobId: string }) {
  const me = useSession().data;
  const { job, snapshot, store, error } = useJobTranscript(space, jobId, me?.id);
  const box = useRef<HTMLDivElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    const el = box.current;
    if (!el || !feed.current) return;
    const sync = () => {
      if (follow.current) el.scrollTop = el.scrollHeight;
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(feed.current);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const messages = snapshot.items
    .filter((i) => i.type === "user" || i.type === "steer" || i.type === "assistant")
    .slice(-12);
  const tool = snapshot.items.findLast((i) => i.type === "tool" && i.status === "running");
  const waiting = snapshot.status === "waiting";
  return (
    <aside
      aria-label="Controlling job activity"
      className="flex h-[clamp(8rem,44%,24rem)] min-h-0 shrink-0 flex-col border-t border-line bg-sheet @[52rem]:h-full @[52rem]:w-[18rem] @[52rem]:border-l @[52rem]:border-t-0"
    >
      <Link
        to={`${spacePath(space)}/${jobId}`}
        className="flex items-center gap-2 px-4 py-3 text-ui font-semibold hover:text-primary"
      >
        <ChatBubbleLeftRightIcon className="size-4 shrink-0 text-primary" />
        <span className="truncate">{job?.title || "Active job"}</span>
      </Link>
      <div
        className="mx-3 flex shrink-0 items-center gap-2 rounded-lg bg-well px-3 py-2 text-micro text-ink-muted"
        role="status"
      >
        <span className={`size-2 shrink-0 rounded-full ${waiting ? "bg-warning" : "bg-primary"}`} />
        <span className="truncate">
          {error
            ? "Chat unavailable"
            : waiting
              ? "Needs your input"
              : tool?.type === "tool"
                ? tool.title
                : "Using desktop"}
        </span>
      </div>
      <div
        ref={box}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 36;
        }}
      >
        <div ref={feed} className="flex flex-col gap-3 p-4 text-ui leading-relaxed">
          {messages.map((m) =>
            m.type === "assistant" ? (
              <Reply key={m.key} store={store} id={m.messageId} />
            ) : (
              <p
                key={m.key}
                className="max-w-[94%] self-end whitespace-pre-wrap break-words rounded-xl bg-primary/10 px-3 py-2"
              >
                {m.text || "Attachment"}
              </p>
            ),
          )}
        </div>
      </div>
    </aside>
  );
}
