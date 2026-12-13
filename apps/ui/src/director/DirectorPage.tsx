import { BookOpenIcon, Cog6ToothIcon, MicrophoneIcon, QueueListIcon } from "@heroicons/react/24/outline";
import type { DirectorStatus } from "@turnpanel/api";
import { Suspense, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useTool } from "../api/hooks";
import { Button } from "../design/button";
import { pluralise } from "../design/format";
import { Callout, Chip, ConfirmDialog, Outcome, Page, PageSkeleton, type Tone } from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { Sheet } from "../shell/Sheet";
import { useVoiceSession } from "../voice/VoicePanel";
import { DirectorHarnessSelect, DirectorModelPicker } from "./DirectorControls";
import { DirectorServiceReviews } from "./DirectorServiceReviews";
import { DirectorSetup } from "./DirectorSetup";
import { DirectorUsage } from "./DirectorUsage";
import { VoiceKeyDialog } from "./DirectorVoice";
import { DirectorWorkPanel, useDirectorWork, waitingCount } from "./DirectorWork";
import { lazyJobView as JobView } from "./lazy-job-view";
import {
  directorStateWords,
  pausedWords,
  UNAVAILABLE_WORDS,
  useDirector,
  useDirectorAction,
} from "./useDirector";

/** `/director` (director.md section 11): the off state, or the Director job's chat under Director's own header. */
export function DirectorPage() {
  const director = useDirector();
  if (director.isPending) {
    return (
      <Sheet label="Director">
        <PageSkeleton label="Loading Director" />
      </Sheet>
    );
  }
  const status = director.data;
  if (!status?.available) {
    const why = status?.unavailableReason ? UNAVAILABLE_WORDS[status.unavailableReason] : undefined;
    return (
      <Sheet label="Director">
        <Page title="Director" description={why ?? "Director isn't available to you here."}>
          <Link to="/" className={`${buttonLinkClass("neutral")} self-start`}>
            Back to home
          </Link>
        </Page>
      </Sheet>
    );
  }
  // Until setup is done (first time, or run again from Settings), the page is Director's setup (director.md §11).
  if (!status.setUp) return <DirectorSetup status={status} />;
  if (!status.enabled || !status.spaceId || !status.jobId) return <DirectorOff />;
  return (
    <DirectorOn key={status.jobId} status={{ ...status, spaceId: status.spaceId, jobId: status.jobId }} />
  );
}

function DirectorOff() {
  const enable = useDirectorAction("director.enable");
  return (
    <Sheet label="Director">
      <Page
        title="Director"
        description="Your own agent for running this organization. It works in a space of its own with your admin access."
      >
        <div className="flex max-w-prose flex-col gap-4">
          <p className="text-body text-ink-muted">
            Director looks after your spaces and people, and asks you before anything that matters. It can
            also answer your jobs' requests when you are away.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" disabled={enable.isPending} onClick={() => enable.mutate({})}>
              {enable.isPending ? "Turning on" : "Turn on Director"}
            </Button>
          </div>
          <Outcome error={enable.error} />
        </div>
      </Page>
    </Sheet>
  );
}

const STATE_TONE = (s: DirectorStatus): Tone =>
  s.state === "running"
    ? "splash"
    : s.state === "paused"
      ? s.pausedReason === "budget"
        ? "danger"
        : "warning"
      : "neutral";

type Located = DirectorStatus & { spaceId: string; jobId: string };

function DirectorOn({ status }: { status: Located }) {
  // `spaces.list` leaves Director spaces out (director.md section 2), so fetch this one by id.
  const spaceQuery = useTool("spaces.get", {}, { space: status.spaceId, retry: 1 });
  const space = spaceQuery.data;
  const save = useDirectorAction("director.settings.set");
  const resume = useDirectorAction("director.resume");
  const reset = useDirectorAction("director.reset");
  const [confirming, setConfirming] = useState(false);
  // Measure the sheet after the rail and sidebars take their share. Keep enough space for the composer before splitting evenly.
  const body = useRef<HTMLDivElement>(null);
  const [docked, setDocked] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [dockOpen, setDockOpen] = useState(true);
  const [mobileOpen, setMobileOpen] = useState(false);
  useLayoutEffect(() => {
    const el = body.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const fits = el.clientWidth >= 800;
      setDocked(fits);
      if (fits) setMobileOpen(false);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const workOpen = docked ? dockOpen : mobileOpen;
  const setWorkOpen = docked ? setDockOpen : setMobileOpen;
  const work = useDirectorWork();
  const open = work.data?.items.length ?? 0;
  const waiting = waitingCount(work.data?.items ?? []);
  const paused = status.state === "paused";
  const session = useVoiceSession(status.spaceId, status.jobId, paused);
  const [editingKey, setEditingKey] = useState(false);
  const missing = session.gate?.available === false && session.gate.missingKey;
  const voice = {
    ...session,
    label: missing ? "Set up Gemini Live" : `Talk to ${status.name}`,
    blocked: paused ? "Resume Director to talk." : missing ? null : session.blocked,
    start: missing ? () => setEditingKey(true) : session.start,
  };
  // A pause by hand or at the budget can be lifted here; lost access and an organization's switch can't.
  const mayResume = paused && (status.pausedReason === "person" || status.pausedReason === "budget");
  return (
    <Sheet label="Director">
      <div className="flex h-full min-h-0 flex-col">
        <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-2 sm:px-6">
          <h1 className="font-display text-body font-semibold">{status.name}</h1>
          <Chip tone={STATE_TONE(status)}>{directorStateWords(status)}</Chip>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <DirectorHarnessSelect status={status} save={save} size="sm" className="!bg-well sm:!w-40" />
            <div className="sm:w-48">
              <DirectorModelPicker status={status} save={save} />
            </div>
            <Button size="sm" variant="ghost" disabled={reset.isPending} onClick={() => setConfirming(true)}>
              Start over
            </Button>
            <button
              type="button"
              className="inline-flex size-8 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink disabled:opacity-50 coarse:size-11"
              title={voice.blocked ?? voice.label}
              aria-label={voice.label}
              disabled={voice.active || !!voice.blocked || !voice.gate}
              onClick={voice.start}
            >
              <MicrophoneIcon aria-hidden="true" className="size-5" />
            </button>
            <button
              type="button"
              aria-pressed={workOpen}
              aria-label={`Work: ${pluralise(open, "job")}${waiting ? `, ${waiting} waiting` : ""}`}
              title="Jobs Director started"
              onClick={() => setWorkOpen(!workOpen)}
              className={`inline-flex h-8 items-center gap-1.5 rounded-sm px-2 text-ui text-ink-muted hover:bg-wash hover:text-ink coarse:h-11 ${workOpen ? "bg-wash text-ink" : ""}`}
            >
              <QueueListIcon aria-hidden="true" className="size-5" />
              <span>Work</span>
              {open ? (
                <span
                  className={`rounded-full px-1.5 text-micro font-medium ${waiting ? "bg-warning/20 text-warning-ink" : "bg-well text-ink-muted"}`}
                >
                  {waiting || open}
                </span>
              ) : null}
            </button>
            <Link
              to={`/spaces/${status.spaceId}/memory`}
              aria-label="Director memory"
              title="Director memory"
              className="inline-flex size-8 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink coarse:size-11"
            >
              <BookOpenIcon aria-hidden="true" className="size-5" />
            </Link>
            <Link
              to="/settings/director"
              aria-label="Director settings"
              title="Director settings"
              className="inline-flex size-8 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink coarse:size-11"
            >
              <Cog6ToothIcon aria-hidden="true" className="size-5" />
            </Link>
          </div>
          <DirectorUsage status={status} />
          {save.error ? <Outcome error={save.error} /> : null}
        </header>
        {session.consent}
        {editingKey && !paused ? (
          <VoiceKeyDialog
            spaceId={status.spaceId}
            onClose={() => setEditingKey(false)}
            onReady={session.start}
          />
        ) : null}
        {voice.live ? <div className="shrink-0 px-4 pt-2 sm:px-6">{voice.live}</div> : null}
        {voice.error ? (
          <p role="alert" className="px-4 py-2 text-ui text-error-ink">
            {voice.error}
          </p>
        ) : null}
        {paused ? (
          <div className="shrink-0 px-4 pt-3 sm:px-6">
            <Callout tone={status.pausedReason === "budget" ? "danger" : "warning"} role="status">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <span className="min-w-0 flex-1">{pausedWords(status.pausedReason)}</span>
                {mayResume ? (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={resume.isPending}
                    onClick={() => resume.mutate({})}
                  >
                    Resume
                  </Button>
                ) : null}
                {status.pausedReason === "budget" ? (
                  <Link to="/settings/director" className="underline underline-offset-2">
                    Change the budget
                  </Link>
                ) : null}
              </div>
              {resume.error ? <Outcome error={resume.error} /> : null}
            </Callout>
          </div>
        ) : null}
        <div ref={body} className="relative flex min-h-0 flex-1">
          <div className="min-h-0 min-w-0 flex-1" inert={(!docked || expanded) && workOpen}>
            {space ? (
              <Suspense fallback={<PageSkeleton label="Loading Director's chat" />}>
                <JobView
                  key={status.jobId}
                  voice={voice}
                  jobId={status.jobId}
                  space={space}
                  embed={{
                    readOnly: false,
                    compact: false,
                    page: true,
                    agentName: status.name,
                    aboveComposer: status.serviceReviews?.length ? (
                      <DirectorServiceReviews reviews={status.serviceReviews} />
                    ) : null,
                  }}
                />
              </Suspense>
            ) : spaceQuery.error ? (
              <div className="px-4 py-3 sm:px-6">
                <Outcome error={spaceQuery.error} />
              </div>
            ) : (
              <PageSkeleton label="Loading Director's chat" />
            )}
          </div>
          <div
            hidden={!workOpen}
            className={
              docked && !expanded
                ? "w-[min(50%,calc(100%_-_480px))] min-w-0 shrink-0"
                : "absolute inset-0 z-20"
            }
          >
            <DirectorWorkPanel
              visible={workOpen}
              expanded={expanded}
              toggleExpand={docked ? () => setExpanded(!expanded) : undefined}
              space={status.spaceId}
              jobId={status.jobId}
              paused={paused}
              onClose={() => setWorkOpen(false)}
            />
          </div>
        </div>
        <ConfirmDialog
          open={confirming}
          onOpenChange={setConfirming}
          title="Start over?"
          confirmLabel="Start over"
          pending={reset.isPending}
          error={reset.error}
          onConfirm={() => reset.mutate({}, { onSuccess: () => setConfirming(false) })}
        >
          <p>
            This conversation is archived and Director starts a new one. Its memory, skills and everything it
            made stay.
          </p>
        </ConfirmDialog>
      </div>
    </Sheet>
  );
}
