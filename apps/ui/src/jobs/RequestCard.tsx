import { CheckCircleIcon, ClockIcon, NoSymbolIcon, ShieldExclamationIcon } from "@heroicons/react/24/outline";
import { useState } from "react";
import { Link } from "react-router";
import { AppIcon } from "../apps/AppIcon";
import { Button } from "../design/button";
import { Chip, Outcome } from "../design/kit";
import { CARD, whoWords } from "./Approvals";
import { QuietLine } from "./QuietLine";
import type { Item } from "./transcript";

type Request = Extract<Item, { type: "request" }>;
export type AppRequest = Extract<Request["request"], { kind: "app_install" }>;
export type AutomationRequest = Extract<Request["request"], { kind: "automation_consent" }>;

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
}

const errorOf = (e: unknown) => (e instanceof Error ? e : new Error("That didn't go through. Try again."));

/**
 * A decision a call in this job left for a person (job-events.md, "Requests"): the one tinted card kind besides
 * approvals and questions. Someone who can't decide sees one quiet line saying who must, with a link to the page.
 */
export function RequestCard({ item, host }: { item: Request; host: RequestHost }) {
  const r = item.request;
  if (item.resolved) return <Settled item={item} host={host} />;
  return r.kind === "app_install" ? (
    <AppCard id={item.requestId} app={r} host={host} />
  ) : (
    <AutomationCard automation={r} host={host} />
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
  const subject = `"${r.name}"`;
  const by = done.by === "system" ? "" : ` ${whoWords(done.by, host.personId)}`;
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
