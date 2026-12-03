import { type ReactNode, useEffect, useRef } from "react";
import { useLocation } from "react-router";
import { useStreamStatus, useTool } from "../api/hooks";
import { useSession } from "../auth/session";
import { useSignInMethods } from "../auth/turnpanel";
import { AnimatePresence, m } from "../motion";
import { PersonLink } from "./PersonLink";
import { usePresence, usePresenceStore } from "./presence";
import { typingSentence } from "./typing";

/** The job a space route has open, from the path: `/spaces/<space>/jobs/<job>`. */
export function openJobOf(pathname: string): string | null {
  const match = /^\/spaces\/[^/]+\/jobs\/([^/]+)$/.exec(pathname);
  const id = match?.[1];
  return id && id !== "all" && id !== "new" ? id : null;
}

/**
 * Tells the server which space this page is in and which job is open, and keeps the space's people live for
 * everything that shows them. Renders nothing. Mounted once inside a space.
 */
export function PresenceReporter({ spaceId }: { spaceId: string }) {
  const store = usePresenceStore();
  const status = useStreamStatus();
  const { pathname } = useLocation();
  const jobId = openJobOf(pathname);
  usePresence(spaceId);
  // After a reconnect the server has forgotten where this page was, so the open job is said again.
  useEffect(() => {
    store?.viewing(spaceId, jobId);
  }, [store, spaceId, jobId, status]);
  return null;
}

/**
 * The faces of the people in the space, under its name in the panel header, with `after` (the Invite button)
 * at the end of the line. Drawn even when you are the only one here, except in TurnPanel Personal, which has
 * nobody else: there the faces show only while someone besides you is here (another of your devices), so a
 * space you use alone has no extra line. A crowd wraps; nobody is hidden. Names are on hover, photos from
 * `people.inSpace`, which every member may read.
 */
export function SpacePresenceLine({ spaceId, after }: { spaceId: string; after?: ReactNode }) {
  const me = useSession().data;
  // Until the server says which edition this is, it counts as Personal, so nothing extra flashes in.
  const methods = useSignInMethods().data;
  const personal = methods === undefined || methods.personal === true;
  const people = usePresence(spaceId);
  const inSpace = useTool("people.inSpace", {}, { space: spaceId, staleTime: 60_000 });
  const images = new Map((inSpace.data?.items ?? []).map((p) => [p.id, p.image]));
  const faces = personal ? people.some((p) => p.personId !== me?.id) : people.length > 0;
  if (!faces && !after) return null;
  // You first, then the others in the order they arrived.
  const ordered = faces
    ? [...people].sort((a, b) => Number(b.personId === me?.id) - Number(a.personId === me?.id))
    : [];
  return (
    <div
      data-space-people=""
      className={`flex flex-wrap items-center gap-x-2 gap-y-1 pb-2 pl-12 pr-3 ${faces ? "mt-2" : "-mt-2.5"}`}
    >
      {ordered.length ? (
        <ul
          aria-label="In this space now"
          data-space-presence=""
          className="flex flex-wrap items-center gap-y-1 [&>li+li]:-ml-1.5"
        >
          {ordered.map((p) => (
            <li key={p.personId} className="flex">
              <PersonLink
                personId={p.personId}
                name={p.name}
                image={images.get(p.personId) ?? null}
                size="sm"
                ringClassName="ring-2 ring-frame"
                label={p.personId === me?.id ? `You (${p.name})` : p.name}
              />
            </li>
          ))}
        </ul>
      ) : null}
      {after}
    </div>
  );
}

/** Other people typing in this job, as one polite status line and a floating chip above the composer. */
export function TypingIndicator({ spaceId, jobId }: { spaceId: string; jobId: string }) {
  const me = useSession().data;
  const people = usePresence(spaceId);
  const names = people.filter((p) => p.personId !== me?.id && p.typingJobId === jobId).map((p) => p.name);
  const sentence = typingSentence(names);
  return (
    <>
      <div role="status" aria-live="polite" className="sr-only" data-typing-status="">
        {sentence}
      </div>
      <div className="pointer-events-none absolute bottom-2 left-4 right-4 sm:left-8 sm:right-8">
        <AnimatePresence initial={false}>
          {sentence ? (
            <m.div
              key="chip"
              aria-hidden="true"
              data-typing-chip=""
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.24 }}
              className="inline-flex w-fit max-w-full items-center gap-2 rounded-full bg-sheet px-3 py-2 text-micro text-ink-muted shadow-float"
            >
              <span className="flex shrink-0 items-center gap-1" aria-hidden="true">
                <span className="typing-dot" />
                <span className="typing-dot" />
                <span className="typing-dot" />
              </span>
              <span className="min-w-0 break-words">{sentence}</span>
            </m.div>
          ) : null}
        </AnimatePresence>
      </div>
    </>
  );
}

/**
 * Wraps the composer and reports typing: any input in it says you are typing, and sending or clearing the
 * line (Enter, or the field going quiet) says you stopped. The server also lets typing lapse on its own.
 */
export function TypingReporter({
  spaceId,
  jobId,
  children,
}: {
  spaceId: string;
  jobId: string;
  children: ReactNode;
}) {
  const store = usePresenceStore();
  const quiet = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(quiet.current), []);
  const say = (typing: boolean) => store?.typing(spaceId, jobId, typing);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a wrapper that only listens to its children's events
    <div
      onInput={(e) => {
        const value = (e.target as HTMLTextAreaElement).value;
        clearTimeout(quiet.current);
        if (!value) return say(false);
        say(true);
        quiet.current = setTimeout(() => say(false), 4000);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          clearTimeout(quiet.current);
          say(false);
        }
      }}
      onSubmit={() => say(false)}
    >
      {children}
    </div>
  );
}
