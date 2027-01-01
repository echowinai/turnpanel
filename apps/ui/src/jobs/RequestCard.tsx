import {
  CheckCircleIcon,
  ClockIcon,
  CommandLineIcon,
  NoSymbolIcon,
  ShieldExclamationIcon,
} from "@heroicons/react/24/outline";
import { useState } from "react";
import { Link } from "react-router";
import { AppIcon } from "../apps/AppIcon";
import { ALWAYS_ALLOW_WARNING } from "../composer/always-allow";
import { Button, field } from "../design/button";
import { Check } from "../design/controls";
import { Chip, Outcome, TONES } from "../design/kit";
import { CARD, whoWords } from "./Approvals";
import { QuietLine } from "./QuietLine";
import type { Item } from "./transcript";

type Request = Extract<Item, { type: "request" }>;
export type AppRequest = Extract<Request["request"], { kind: "app_install" }>;
export type AutomationRequest = Extract<Request["request"], { kind: "automation_consent" }>;
export type DirectorRequest = Extract<Request["request"], { kind: "director_confirm" }>;
export type CleanupRequest = Extract<Request["request"], { kind: "job_cleanup" }>;
type CleanupItem = CleanupRequest["items"][number];

/**
 * What a request card does and who may do it. The deciding is the same tools the Apps and Automations pages call,
 * as the signed-in person (the server's rules stay where they are); the card only picks which to call.
 */
export interface RequestHost {
  personId: string;
  /** Whether this person may install apps in this space (`apps.install`). */
  mayInstall: boolean;
  /** `apps.install` with the hash the card showed; rejects when the app changed since. */
  approveApp(input: { appId: string; manifestHash: string }): Promise<unknown>;
  /** `requests.dismiss`: Not now. */
  dismissApp(input: { requestId: string }): Promise<unknown>;
  /** `automations.consent`. */
  consent(input: { automationId: string; grant: boolean }): Promise<unknown>;
  appHref: string;
  automationHref(automationId: string): string;
  /** Whether this person may close what the job left open (its owner or a space admin, `requests.cleanup`). */
  decideHelp?:
    | ((requestId: string, decision: "prepare" | "decline") => Promise<{ status: string; next: string }>)
    | undefined;
  mayCleanup: boolean;
  /** `requests.cleanup`: closes the items in `close` and keeps the rest of the prompt's items open. */
  cleanup(input: { requestId: string; close: string[] }): Promise<unknown>;
  /** `director.confirm`: allows or denies the call Director recorded, with a note Director is told. */
  directorConfirm(input: { requestId: string; allow: boolean; note?: string }): Promise<unknown>;
}

const errorOf = (e: unknown) => (e instanceof Error ? e : new Error("That didn't go through. Try again."));

/**
 * A decision a call in this job left for a person (job-events.md, "Requests"): the one tinted card kind besides
 * approvals and questions. Someone who can't decide sees one quiet line saying who must, with a link to the page.
 */
export function RequestCard({ item, host }: { item: Request; host: RequestHost }) {
  const r = item.request;
  if (r.kind === "worker_need") return <WorkerCard item={item} host={host} />;
  if (r.kind === "job_cleanup") return <CleanupLine item={item} cleanup={r} host={host} />;
  if (item.resolved) return <Settled item={item} host={host} />;
  if (r.kind === "director_confirm") return <DirectorCard id={item.requestId} confirm={r} host={host} />;
  return r.kind === "app_install" ? (
    <AppCard id={item.requestId} app={r} host={host} />
  ) : (
    <AutomationCard automation={r} host={host} />
  );
}

/** "2 terminals and 1 tab": what a cleanup prompt is about, counted by kind. */
export function cleanupCount(items: readonly CleanupItem[]): string {
  const terminals = items.filter((i) => i.kind === "terminal").length;
  const tabs = items.length - terminals;
  const parts = [
    terminals ? `${terminals} ${terminals === 1 ? "terminal" : "terminals"}` : "",
    tabs ? `${tabs} ${tabs === 1 ? "browser tab" : "browser tabs"}` : "",
  ].filter(Boolean);
  return parts.join(" and ");
}

/** The prompt's heading: "This job left 2 terminals and 1 browser tab open." */
export function cleanupTitle(cleanup: CleanupRequest): string {
  return `This job left ${cleanupCount(cleanup.items)} open`;
}

/** Why an item wasn't closed by itself, in a few words. */
const WHY: Record<CleanupItem["why"], string> = {
  port: "A server is listening on a port",
  waiting: "Waiting for input",
  watched: "Open on someone's screen",
  busy: "Still printing output",
  open: "Open in the browser",
};

/**
 * The items of a cleanup prompt, each with a box: checked ones close, unchecked ones stay open and aren't asked about
 * again in this job.
 */
export function CleanupItems({
  cleanup,
  closing,
  onChange,
  disabled,
}: {
  cleanup: CleanupRequest;
  closing: ReadonlySet<string>;
  onChange(next: Set<string>): void;
  disabled?: boolean;
}) {
  return (
    <>
      <p className="text-ui text-ink-muted">
        Checked items close. Unchecked ones stay open and you won't be asked about them again in this job.
      </p>
      <ul className="flex flex-col gap-1">
        {cleanup.items.map((i) => (
          <li key={i.id} className="rounded-sm bg-well px-3 py-2">
            <Check
              label={
                <span className="[overflow-wrap:anywhere]">
                  {i.kind === "terminal" ? "Terminal" : "Tab"}: {i.title}
                </span>
              }
              hint={WHY[i.why]}
              checked={closing.has(i.id)}
              disabled={disabled}
              onCheckedChange={(on) => {
                const next = new Set(closing);
                if (on) next.add(i.id);
                else next.delete(i.id);
                onChange(next);
              }}
            />
          </li>
        ))}
      </ul>
    </>
  );
}

/**
 * The chat's line for a cleanup prompt: the outcome once decided (nothing once withdrawn, since the next turn end
 * asks again), and while open, for someone who can't decide, who can.
 */
function CleanupLine({ item, cleanup, host }: { item: Request; cleanup: CleanupRequest; host: RequestHost }) {
  const done = item.resolved;
  if (done?.outcome === "superseded") return null;
  if (done) {
    const by = done.by === "system" ? "" : ` ${whoWords(done.by, host.personId)}`;
    return (
      <QuietLine
        icon={done.outcome === "approved" ? CheckCircleIcon : CommandLineIcon}
        tone={done.outcome === "approved" ? "done" : "neutral"}
      >
        {done.outcome === "approved"
          ? `Closed what this job left open${by}.`
          : `Kept ${cleanupCount(cleanup.items)} open${by}.`}
      </QuietLine>
    );
  }
  return (
    <QuietLine icon={CommandLineIcon}>
      {`${cleanupTitle(cleanup)}. Its owner can close ${cleanup.items.length === 1 ? "it" : "them"} or keep ${cleanup.items.length === 1 ? "it" : "them"}.`}
    </QuietLine>
  );
}

/** What an app asks to do, one row per capability on a `well`; an update marks what it adds. */
export function AppAsks({ app }: { app: AppRequest }) {
  return (
    <>
      <p className="text-ui text-ink-muted">
        {app.updated ? "This update asks for more than the installed version." : "This app asks to:"}
      </p>
      <ul className="flex flex-col gap-1">
        {app.capabilities.map((c) => (
          <li key={c.capability} className="flex items-center gap-2 rounded-sm bg-well px-3 py-2 text-ui">
            <span className="min-w-0 grow [overflow-wrap:anywhere]">{c.description}</span>
            {app.updated && c.added ? <Chip tone="warning">New</Chip> : null}
          </li>
        ))}
      </ul>
    </>
  );
}

/** When an automation runs and as whom, and what that means for this person. */
export function AutomationFacts({ automation, mine }: { automation: AutomationRequest; mine: boolean }) {
  return (
    <>
      {automation.description ? (
        <p className="text-body [overflow-wrap:anywhere]">{automation.description}</p>
      ) : null}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-sm bg-well p-3 text-ui">
        <dt className="text-ink-muted">When</dt>
        <dd>{automation.triggerSummary}</dd>
        <dt className="text-ink-muted">Runs as</dt>
        <dd>{mine ? "You" : automation.runAsName}</dd>
      </dl>
      <p className="text-ui text-ink-muted">
        {mine
          ? "It would use your sign-ins and personal secrets in this space, and keep running while you are away."
          : `It would use ${automation.runAsName}'s sign-ins and personal secrets, so only they can allow it.`}
      </p>
    </>
  );
}

/** The one quiet line after a decision, or after the thing changed before anyone decided. */
function Settled({ item, host }: { item: Request; host: RequestHost }) {
  const done = item.resolved;
  if (!done) return null;
  const r = item.request;
  if (r.kind === "worker_need" || r.kind === "job_cleanup") return null;
  const by = done.by === "system" ? "" : ` ${whoWords(done.by, host.personId)}`;
  if (r.kind === "director_confirm") {
    const word =
      done.outcome === "approved" ? "Allowed" : done.outcome === "superseded" ? "No longer needed" : "Denied";
    return (
      <QuietLine
        icon={done.outcome === "approved" ? CheckCircleIcon : NoSymbolIcon}
        tone={done.outcome === "approved" ? "done" : done.outcome === "declined" ? "failed" : "neutral"}
      >
        {`${word}: ${r.summary}${by}.`}
      </QuietLine>
    );
  }
  const subject = `"${r.name}"`;
  if (done.outcome === "approved") {
    return (
      <QuietLine icon={CheckCircleIcon} tone="done">
        {r.kind === "app_install"
          ? `${subject} ${r.updated ? "updated" : "installed"}${by}.`
          : `${subject} allowed to run as ${r.runAsName}${by}.`}
      </QuietLine>
    );
  }
  if (done.outcome === "superseded") {
    return (
      <QuietLine icon={ClockIcon}>
        {r.kind === "app_install"
          ? `${subject} changed before it was decided. The job asks again if it still needs it.`
          : `${subject} changed or was removed before it was decided.`}
      </QuietLine>
    );
  }
  return (
    <QuietLine icon={NoSymbolIcon} tone={done.outcome === "declined" ? "failed" : "neutral"}>
      {r.kind === "app_install"
        ? `${subject} not installed${by}.`
        : `${subject} not allowed to run as ${r.runAsName}${by}.`}
    </QuietLine>
  );
}

function AppCard({ id, app, host }: { id: string; app: AppRequest; host: RequestHost }) {
  const [pending, setPending] = useState<"approve" | "dismiss" | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const title = `${app.updated ? "Update" : "Install"} ${app.name}?`;

  const run = async (which: "approve" | "dismiss") => {
    setPending(which);
    setError(null);
    try {
      if (which === "approve") await host.approveApp({ appId: app.appId, manifestHash: app.manifestHash });
      else await host.dismissApp({ requestId: id });
    } catch (e) {
      setError(errorOf(e));
    } finally {
      setPending(null);
    }
  };

  return (
    <section
      aria-label={`Needs your approval: ${title}`}
      {...(host.mayInstall ? { "data-needs-answer": true } : {})}
      className={CARD}
    >
      <h4 className="flex items-center gap-3 text-ui font-semibold text-warning-ink">
        <AppIcon
          name={app.name}
          iconUrl={app.iconUrl}
          className="size-7 rounded-sm bg-well"
          letterClassName="text-ui font-semibold text-ink"
        />
        <span className="min-w-0 [overflow-wrap:anywhere]">{title}</span>
      </h4>
      <AppAsks app={app} />
      {host.mayInstall ? (
        <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
          <Button variant="ghost" disabled={pending !== null} onClick={() => void run("dismiss")}>
            Not now
          </Button>
          <Button variant="primary" disabled={pending !== null} onClick={() => void run("approve")}>
            {pending === "approve" ? "Installing" : "Approve and install"}
          </Button>
        </div>
      ) : (
        <p className="text-ui text-ink-muted">
          Someone who can install apps in this space needs to approve it.{" "}
          <Link to={host.appHref} className="underline underline-offset-2 hover:text-ink">
            Open Apps
          </Link>
        </p>
      )}
      {error ? <Outcome error={error} /> : null}
    </section>
  );
}

function AutomationCard({ automation, host }: { automation: AutomationRequest; host: RequestHost }) {
  const [pending, setPending] = useState<boolean>(false);
  const [error, setError] = useState<Error | null>(null);
  const mine = automation.runAs.id === host.personId;

  const decide = async (grant: boolean) => {
    setPending(true);
    setError(null);
    try {
      await host.consent({ automationId: automation.automationId, grant });
    } catch (e) {
      setError(errorOf(e));
    } finally {
      setPending(false);
    }
  };

  return (
    <section
      aria-label={`${mine ? "Needs your consent" : "Waiting for consent"}: ${automation.name}`}
      {...(mine ? { "data-needs-answer": true } : {})}
      className={CARD}
    >
      <h4 className="flex items-center gap-2 text-ui font-semibold text-warning-ink">
        <ShieldExclamationIcon aria-hidden="true" className="size-4 shrink-0" />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {mine
            ? `Allow "${automation.name}" to run as you?`
            : `"${automation.name}" needs ${automation.runAsName} to allow it`}
        </span>
      </h4>
      <AutomationFacts automation={automation} mine={mine} />
      {mine ? (
        <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
          <Button variant="ghost" disabled={pending} onClick={() => void decide(false)}>
            Decline
          </Button>
          <Button variant="primary" disabled={pending} onClick={() => void decide(true)}>
            Allow
          </Button>
        </div>
      ) : (
        <p className="text-ui text-ink-muted">
          <Link
            to={host.automationHref(automation.automationId)}
            className="underline underline-offset-2 hover:text-ink"
          >
            Open the automation
          </Link>
        </p>
      )}
      {error ? <Outcome error={error} /> : null}
    </section>
  );
}

/** The question a Director request puts to its person, as its heading. */
export const directorQuestion = ({ permission }: DirectorRequest): string =>
  permission?.unrestricted
    ? "Let this job act without asking?"
    : permission
      ? "Change this job's permissions?"
      : "Allow Director to do this?";

/** Consent to a mode is for one job, and the button says so. */
export const directorAllow = ({ permission }: DirectorRequest): string =>
  permission ? "Allow for this job" : "Allow";

/** What Director asks to do: its summary, and the tool it would call. */
export function DirectorAsks({ confirm }: { confirm: DirectorRequest }) {
  const { permission, spaceId } = confirm;
  if (permission)
    return (
      <>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-sm bg-well p-3 text-ui [&>dd]:[overflow-wrap:anywhere] [&>dt]:text-ink-muted">
          <dt>Job</dt>
          <dd>
            {spaceId ? (
              <Link className="link" to={`/spaces/${spaceId}/jobs/${permission.jobId}`}>
                {permission.title ?? "Open job"}
              </Link>
            ) : (
              (permission.title ?? permission.jobId)
            )}
          </dd>
          <dt>Agent</dt>
          <dd>{permission.harnessLabel}</dd>
          <dt>Now</dt>
          <dd>{permission.fromLabel}</dd>
          <dt>Change to</dt>
          <dd>{permission.toLabel}</dd>
          <dt>Director says</dt>
          <dd>{permission.reason}</dd>
        </dl>
        <p
          className={`rounded-sm px-3 py-2 text-ui ${TONES[permission.unrestricted ? "warning" : "neutral"]}`}
        >
          {permission.unrestricted ? ALWAYS_ALLOW_WARNING : permission.description} This covers only this job.
          Director can ask once, and you can change the mode back in the job.
        </p>
      </>
    );
  return (
    <>
      <p className="text-body [overflow-wrap:anywhere]">{confirm.summary}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-sm bg-well p-3 text-ui">
        <dt className="text-ink-muted">Tool</dt>
        <dd className="font-mono [overflow-wrap:anywhere]">{confirm.tool}</dd>
      </dl>
    </>
  );
}

/** Director's call waits for its person: Allow runs exactly what was recorded, Deny tells Director, each with a note. */
function DirectorCard({ id, confirm, host }: { id: string; confirm: DirectorRequest; host: RequestHost }) {
  const [pending, setPending] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState<Error | null>(null);
  const decide = async (allow: boolean) => {
    setPending(true);
    setError(null);
    try {
      const text = note.trim();
      await host.directorConfirm({ requestId: id, allow, ...(text ? { note: text } : {}) });
    } catch (e) {
      setError(errorOf(e));
    } finally {
      setPending(false);
    }
  };
  return (
    <section aria-label="Director needs your approval" data-needs-answer className={CARD}>
      <h4 className="flex items-center gap-2 text-ui font-semibold text-warning-ink">
        <ShieldExclamationIcon aria-hidden="true" className="size-4 shrink-0" />
        <span className="min-w-0">{directorQuestion(confirm)}</span>
      </h4>
      <DirectorAsks confirm={confirm} />
      <input
        aria-label="Note for Director"
        placeholder="Add a note (optional)"
        className={field}
        value={note}
        disabled={pending}
        onChange={(e) => setNote(e.target.value)}
      />
      <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
        <Button variant="ghost" disabled={pending} onClick={() => void decide(false)}>
          Deny
        </Button>
        <Button variant="primary" disabled={pending} onClick={() => void decide(true)}>
          {directorAllow(confirm)}
        </Button>
      </div>
      {error ? <Outcome error={error} /> : null}
    </section>
  );
}

function WorkerCard({ item, host }: { item: Request; host: RequestHost }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const r = item.request;
  if (r.kind !== "worker_need") return null;
  const { name, kind, reason } = r.need;
  if (item.resolved)
    return (
      <QuietLine icon={item.resolved.outcome === "approved" ? CheckCircleIcon : NoSymbolIcon}>
        {name}{" "}
        {item.resolved.outcome === "approved"
          ? "is ready."
          : item.resolved.outcome === "declined"
            ? "was declined."
            : "is no longer requested."}
      </QuietLine>
    );
  const decide = async (choice: "prepare" | "decline") => {
    if (!host.decideHelp || busy) return;
    setBusy(true);
    try {
      const result = await host.decideHelp(item.requestId, choice);
      setNotice(result.next);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "Could not resolve this request.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="rounded-sm border border-line bg-sheet p-3 text-ui">
      <strong>
        Requested {kind === "harness" ? "agent" : "package"} · {name}
      </strong>
      <p className="mt-1 text-ink-muted [overflow-wrap:anywhere]">{reason}</p>
      {host.decideHelp && host.personId === r.ownerId ? (
        <div className="mt-3 flex gap-2">
          <Button disabled={busy} onClick={() => void decide("prepare")}>
            Prepare {name}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => void decide("decline")}>
            Decline
          </Button>
        </div>
      ) : null}
      {notice ? <p role="status">{notice}</p> : null}
    </section>
  );
}
