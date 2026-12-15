import {
  ArrowPathIcon,
  ArrowPathRoundedSquareIcon,
  BanknotesIcon,
  BoltIcon,
  CalendarDaysIcon,
  ChartBarIcon,
  ExclamationTriangleIcon,
  FireIcon,
  InformationCircleIcon,
  PauseIcon,
} from "@heroicons/react/16/solid";
import { useQueryClient } from "@tanstack/react-query";
import type { harnessTools } from "@turnpanel/api";
import {
  WidgetAge,
  WidgetBadge,
  WidgetBar,
  WidgetIcon,
  WidgetRow,
  WidgetStat,
  widgetTone,
} from "@turnpanel/app-sdk/react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { formatTokens } from "../design/format";
import { useVisibleNow } from "../design/visibility";
import { HarnessLogo } from "../harnesses/HarnessLogo";
import { usageAccountLabel } from "./usage-account";
import { accountUsageName, accountUsageTitle, needsSignIn, usageAge } from "./usage-freshness";
import { usageProjection, usageResetsIn, usageWindowKind } from "./usage-window";
import { WidgetFrame } from "./WidgetFrame";
import { confirmWidgetData } from "./widget-action";
import { useRemembered } from "./widget-cache";

/**
 * The widget's read: the last snapshot at once (the server refreshes it in the background and says so on the
 * stream), with every account the person keeps (harnesses.md §9, "Snapshots" and "Every account").
 */
const USAGE_INPUT = { stale: true, allAccounts: true } as const;
/** Shown from this browser's copy while the first answer comes; the age says how old it is. */
const REMEMBER_MS = 7 * 24 * 60 * 60 * 1000;

let usageTimeFmt: Intl.DateTimeFormat | undefined;
let usageDateTimeFmt: Intl.DateTimeFormat | undefined;

const time = (iso: string) => {
  if (!usageTimeFmt) {
    usageTimeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
  }
  return usageTimeFmt.format(new Date(iso));
};
const dateTime = (iso: string) => {
  if (!usageDateTimeFmt) {
    usageDateTimeFmt = new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  }
  return usageDateTimeFmt.format(new Date(iso));
};

const WINDOW_ICON = { session: BoltIcon, week: CalendarDaysIcon, other: ChartBarIcon } as const;

/**
 * The caller's own account allowances in this space, never other members' limits or token estimates. Collapsed,
 * each harness is a row (logo, name, state) over its account and allowance bars, with the person's other accounts
 * listed under it; the chevron opens resets and ages in place (ticket #128).
 */
export function HarnessUsageCard({ spaceId }: { spaceId?: string }) {
  const usage = useTool("harnesses.usage", USAGE_INPUT, {
    space: spaceId,
    enabled: Boolean(spaceId),
    // While the widget is on screen (not in a background tab). Each read is the server's cache; it decides when the
    // provider is asked, and a newer reading from anywhere (another tab, a job's turn) arrives on the stream.
    refetchInterval: 5 * 60_000,
    staleTime: 60_000,
  });
  const data = useRemembered(spaceId ? `usage.${spaceId}` : null, usage.data, REMEMBER_MS);
  // Harnesses with numbers, ones that need the person (an expired sign-in) or are paused, and ones whose read came
  // back empty or failed, so the card says why. Harnesses with no allowance query stay out: an account name with no
  // usage under it says nothing (decided 2026-11-14).
  const shown =
    data?.items.filter(
      (item) =>
        item.status === "expired" ||
        item.status === "rate_limited" ||
        item.status === "unavailable" ||
        item.windows.some((window) => window.usedPercent !== null || window.resetsAt !== null),
    ) ?? [];
  // All displayed ages and reset countdowns are in minutes; only a live burn projection (<= 2m fresh window)
  // needs a 1s tick to expire promptly, so idle usage cards tick every 30s instead of every second.
  const hasBurn = shown.some((item) =>
    item.windows.some((window) => window.minutesToLimit != null && window.minutesToLimit <= 10),
  );
  const now = useVisibleNow(shown.length > 0, hasBurn ? 1000 : 30_000);
  const client = useQueryClient();
  const refresh = useToolMutation("harnesses.usage", {
    space: spaceId,
    onSuccess: (fresh) =>
      confirmWidgetData(client, toolKey("harnesses.usage", spaceId ?? null, USAGE_INPUT), fresh),
  });
  const busy = usage.isFetching || refresh.isPending;
  const retry = () => refresh.mutate({ refresh: true, allAccounts: true });
  // The numbers stay; only a quiet control says the last try didn't get newer ones.
  const failed = Boolean(data) && (refresh.isError || (usage.isError && !refresh.isSuccess));
  // One quiet age for the card: the oldest reading shown, so "2m" never hides an older one.
  const ages = shown
    .filter((item) => item.status !== "unsupported" && item.checkedAt)
    .map((item) => item.checkedAt as string)
    .sort();
  const oldest = ages[0];
  const oldestAge = oldest ? usageAge(oldest, now) : null;
  return (
    <WidgetFrame
      title="Usage"
      busy={busy}
      details={spaceId && data && shown.length > 0 ? <UsageDetails items={shown} now={now} /> : undefined}
      actions={
        <>
          <Link
            to={spaceId ? `/spaces/${spaceId}/usage` : "/usage"}
            title="Usage observability"
            aria-label="Usage observability"
            className="flex size-7 coarse:size-11 items-center justify-center rounded-sm text-ink-subtle hover:bg-wash focus-visible:outline-2 focus-visible:outline-splash"
          >
            <ChartBarIcon className="size-4" aria-hidden="true" />
          </Link>
          {failed ? <CouldNotRefresh onRetry={retry} disabled={busy} /> : null}
          {oldest ? <WidgetAge at={oldest} now={now} outOfDate={oldestAge?.outOfDate ?? false} /> : null}
          <button
            type="button"
            aria-label="Refresh usage"
            title="Refresh usage"
            disabled={!spaceId || busy}
            onClick={retry}
            className="flex size-7 coarse:size-11 items-center justify-center rounded-sm text-ink-subtle hover:bg-wash hover:text-ink focus-visible:outline-2 focus-visible:outline-splash disabled:opacity-40"
          >
            <ArrowPathIcon
              className={`size-3.5 ${busy ? "animate-spin motion-reduce:animate-none" : ""}`}
              aria-hidden="true"
            />
          </button>
        </>
      }
    >
      {!spaceId ? (
        <p className="text-micro text-ink-subtle">Open a space to see your account limits.</p>
      ) : !data && usage.isError ? (
        <p role="status" className="text-micro text-ink-subtle">
          Usage is unavailable. Try refreshing.
        </p>
      ) : !data ? (
        <UsageSkeleton />
      ) : shown.length === 0 ? (
        <p className="text-micro text-ink-subtle">No account usage available yet.</p>
      ) : (
        shown.map((item) => (
          <HarnessUsage
            key={item.harness}
            item={item}
            now={now}
            spaceId={spaceId}
            onRetry={retry}
            busy={busy}
          />
        ))
      )}
      {spaceId ? <CustomModelUsage spaceId={spaceId} /> : null}
    </WidgetFrame>
  );
}

/**
 * Tokens this space used on custom models (an organization's own providers) in the last 30 days, apart from the
 * subscription accounts above: they are paid per token, if at all, not out of an allowance.
 */
function CustomModelUsage({ spaceId }: { spaceId: string }) {
  const usage = useTool("providers.usage", { spaceId, days: 30 }, { staleTime: 60_000, retry: false });
  const items = (usage.data?.items ?? []).filter((r) => r.requests > 0);
  if (items.length === 0) return null;
  return (
    <section aria-label="Custom models" className="flex flex-col gap-1 pt-2">
      <h3 className="text-micro font-semibold text-ink-subtle">Custom models, last 30 days</h3>
      <ul className="flex flex-col gap-0.5">
        {items.map((r) => (
          <li key={r.model} className="flex items-baseline gap-2 text-micro text-ink">
            <span className="min-w-0 flex-1 truncate font-mono">{r.model}</span>
            <span className="shrink-0 text-ink-muted">
              {formatTokens(r.promptTokens)} in · {formatTokens(r.completionTokens)} out
              {r.costUsd !== undefined ? ` · $${r.costUsd.toFixed(2)}` : ""}
              {r.estimatedRequests > 0 ? " (estimated)" : ""}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Only while there has never been a reading: after that the last one shows and updates in place. */
function UsageSkeleton() {
  return (
    <div role="status" className="space-y-2">
      <span className="sr-only">Checking account limits…</span>
      {[0, 1].map((row) => (
        <div key={row} aria-hidden="true" className="space-y-1.5">
          <div className="flex items-center gap-1.5">
            <span className="skeleton size-3.5" />
            <span className="skeleton size-[1.125rem] rounded-full" />
          </div>
          <div className="grid grid-cols-2 gap-x-3">
            <span className="skeleton block h-1.5 rounded-full" />
            <span className="skeleton block h-1.5 rounded-full" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** A refresh that failed: one warning glyph and the word Retry, the reason on hover and for screen readers. */
function CouldNotRefresh({
  onRetry,
  disabled,
  reason,
}: {
  onRetry: () => void;
  disabled: boolean;
  reason?: string | null;
}) {
  const label = "Couldn't refresh. Retry";
  return (
    <span role="status" className="inline-flex">
      <button
        type="button"
        onClick={onRetry}
        disabled={disabled}
        aria-label={label}
        title={reason ? `Couldn't refresh: ${reason}` : "Couldn't refresh"}
        className="inline-flex min-h-6 items-center rounded-full focus-visible:outline-2 focus-visible:outline-splash disabled:opacity-40 coarse:min-h-11"
      >
        <WidgetBadge tone="warning" icon={<ExclamationTriangleIcon />}>
          Retry
        </WidgetBadge>
      </button>
    </span>
  );
}

function SignInBadge({ spaceId, title }: { spaceId: string; title: string }) {
  return (
    <Link
      to={`/spaces/${spaceId}/settings/tools`}
      aria-label="Sign in again"
      title={title}
      className="inline-flex min-h-6 items-center rounded-full focus-visible:outline-2 focus-visible:outline-splash coarse:min-h-11"
    >
      <WidgetBadge tone="warning" icon={<ExclamationTriangleIcon />}>
        Sign in
      </WidgetBadge>
    </Link>
  );
}

/** The burn indicator: a flame and "~8m" when a fresh reading projects a limit within ten minutes. */
function BurnStat({
  item,
  harness,
  now,
}: {
  item: { stale: boolean; checkedAt: string | null; windows: harnessTools.HarnessUsageWindow[] };
  harness: string;
  now: number;
}) {
  const soonest = item.windows
    .map((window) => ({ window, minutes: usageProjection(item, window, now) }))
    .filter(
      (entry): entry is { window: harnessTools.HarnessUsageWindow; minutes: number } =>
        entry.minutes !== null,
    )
    .sort((a, b) => a.minutes - b.minutes)[0];
  // A reserved, empty status keeps the announcement in one place as the projection comes and goes.
  return (
    <span role="status" className="inline-flex">
      {soonest ? (
        <WidgetStat
          tone="warning"
          icon={<FireIcon />}
          value={`~${soonest.minutes}m`}
          label={`${harness} ${soonest.window.label}: at this rate, limit in ~${soonest.minutes} min${
            soonest.window.burnPercentPerMinute != null
              ? `, recent burn ${soonest.window.burnPercentPerMinute.toFixed(1)}%/min`
              : ""
          }`}
        />
      ) : null}
    </span>
  );
}

/** One harness, collapsed: logo, name and state, then the account under it, then a bar per allowance window. */
function HarnessUsage({
  item,
  now,
  spaceId,
  onRetry,
  busy,
}: {
  item: harnessTools.HarnessUsage;
  now: number;
  spaceId: string;
  onRetry: () => void;
  busy: boolean;
}) {
  const others = (item.allAccounts ?? []).filter((account) => !account.active);
  // A failed refresh (not a pause the provider asked for, which says when it checks again, nor numbers that only the
  // harness's next job brings, which a retry can't).
  const couldNotRefresh = item.stale && !item.retryAt && !item.untilNextJob;
  const hasBars = item.windows.length > 0;
  // Whose usage it is only names an account that has usage to show.
  const who = hasBars ? usageAccountLabel(item) : undefined;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a harness's row and bars are a named group, not a form's fieldset
    <div role="group" aria-label={item.label}>
      <WidgetRow>
        <HarnessLogo id={item.harness} label={item.label} className="size-3.5 text-[10px]" />
        <span className="shrink-0 font-semibold text-ink">{item.label}</span>
        <span className="min-w-0 flex-1" />
        <BurnStat item={item} harness={item.label} now={now} />
        {item.status === "expired" ? (
          <SignInBadge spaceId={spaceId} title={item.note ?? "Sign-in expired"} />
        ) : item.retryAt ? (
          <WidgetBadge
            tone="warning"
            icon={<PauseIcon />}
            title={`${item.note ? `${item.note} ` : ""}Checking again after ${time(item.retryAt)}`}
          >
            Paused
          </WidgetBadge>
        ) : couldNotRefresh ? (
          <CouldNotRefresh onRetry={onRetry} disabled={busy} reason={item.note} />
        ) : item.note && item.status !== "unsupported" && !hasBars ? (
          <WidgetBadge icon={<InformationCircleIcon />} title={item.note}>
            No data
          </WidgetBadge>
        ) : item.note && item.status !== "unsupported" ? (
          <WidgetIcon label={item.note}>
            <InformationCircleIcon />
          </WidgetIcon>
        ) : null}
      </WidgetRow>
      {who?.text ? (
        <WidgetRow current={who.active}>
          {/*
           * Whose usage it is: the email, or with several accounts the name the person gave the one in use, after the
           * green dot that marks it in use, truncating with the whole of it on hover.
           */}
          <span className="flex min-w-0 flex-1 items-center gap-1.5 pl-1 text-ink-subtle" title={who?.title}>
            <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-accent" />
            <span className="min-w-0 truncate">{who?.text}</span>
          </span>
        </WidgetRow>
      ) : null}
      {hasBars ? <UsageBars harness={item.label} item={item} now={now} /> : null}
      {/* The person's other accounts right under the one in use, which isn't listed again. */}
      {others.length > 0 ? (
        <ul aria-label={`${item.label} accounts`} className="mt-1 space-y-1">
          {others.map((account, index) => (
            <AccountUsage
              key={account.id}
              harness={item.label}
              account={account}
              index={index}
              now={now}
              spaceId={spaceId}
            />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * The allowance windows, one to a reading: the kind's icon, the window's name, when it resets and the percent on a
 * line, then the bar across the width under it.
 */
function UsageBars({
  harness,
  item,
  now,
}: {
  harness: string;
  item: { stale: boolean; checkedAt: string | null; windows: harnessTools.HarnessUsageWindow[] };
  now: number;
}) {
  return (
    <div className="mt-1 space-y-1.5">
      {item.windows.map((window) => {
        const Icon = WINDOW_ICON[usageWindowKind(window)];
        const pct = window.usedPercent === null ? null : Math.round(window.usedPercent);
        const projecting = usageProjection(item, window, now) !== null;
        const label = [
          `${harness} ${window.label} usage ${pct === null ? "not reported" : `${pct}%`}`,
          window.resetsAt ? `resets ${dateTime(window.resetsAt)}` : null,
        ]
          .filter(Boolean)
          .join(", ");
        const resetsIn = usageResetsIn(window.resetsAt, now);
        return (
          <WidgetBar
            key={window.id}
            value={pct}
            label={label}
            icon={<Icon />}
            caption={window.label}
            // The bar's label already says when it resets, so this is for the eye only.
            aside={
              resetsIn && window.resetsAt ? (
                <span
                  title={`Resets ${dateTime(window.resetsAt)}`}
                  className="inline-flex items-center gap-0.5"
                >
                  <ArrowPathRoundedSquareIcon className="size-3 shrink-0" />
                  {resetsIn}
                </span>
              ) : undefined
            }
            tone={projecting ? "warning" : widgetTone(pct)}
          />
        );
      })}
    </div>
  );
}

/** A reset in few words: the time today, the weekday within the week, else the date. */
const resetWhen = (iso: string, now: number) => {
  const at = new Date(iso);
  const clock = time(iso);
  if (at.toDateString() === new Date(now).toDateString()) return `Today ${clock}`;
  if (at.getTime() - now < 6 * 24 * 60 * 60 * 1000)
    return `${at.toLocaleDateString(undefined, { weekday: "short" })} ${clock}`;
  return dateTime(iso);
};

/**
 * The expanded view: what the row and its bars leave out. Per harness, when each window resets (its percent is on
 * the bar), the burn line, a note only when something is wrong, and one quiet line with the age and any pause.
 */
function UsageDetails({ items, now }: { items: harnessTools.HarnessUsage[]; now: number }) {
  return items.map((item) => {
    const who = item.windows.length > 0 ? usageAccountLabel(item) : undefined;
    const email = who ? item.account?.trim() || null : null;
    // A routine note ("As of your last Claude Code job.") goes on hover; one about a problem stays in view.
    const trouble =
      (item.stale && !item.untilNextJob) ||
      item.status === "expired" ||
      item.status === "unavailable" ||
      item.status === "rate_limited";
    const note = item.note && item.status !== "unsupported" ? item.note : null;
    return (
      <div key={item.harness} className="space-y-1">
        <p className="flex min-w-0 items-center gap-1.5">
          <HarnessLogo id={item.harness} label={item.label} className="size-3.5 text-[10px]" />
          <span className="shrink-0 font-semibold text-ink">{item.label}</span>
          {/* What the row above leaves out: the email, when the row names the account in use by its name. */}
          {who?.active && email && who.text !== email ? (
            <span className="min-w-0 truncate text-ink-subtle" title={who?.title ?? email}>
              {email}
            </span>
          ) : null}
        </p>
        <WindowLines item={item} now={now} />
        {note && trouble ? (
          <p className={item.status === "expired" ? "text-warning-ink" : "text-ink-subtle"}>{note}</p>
        ) : null}
        <DetailsFooter item={item} now={now} note={note && !trouble ? note : null} />
      </div>
    );
  });
}

/** Each window on one line: its name and when it resets, with the burn line under it while it projects. */
function WindowLines({
  item,
  now,
}: {
  item: { stale: boolean; checkedAt: string | null; windows: harnessTools.HarnessUsageWindow[] };
  now: number;
}) {
  return item.windows.map((window) => {
    const minutes = usageProjection(item, window, now);
    return (
      <div key={window.id}>
        <p className="flex min-w-0 items-center gap-2">
          <span className="min-w-[6ch] flex-1 truncate" title={window.label}>
            {window.label}
          </span>
          {window.usedPercent === null ? (
            <span className="shrink-0 text-ink-subtle">Not reported</span>
          ) : window.resetsAt ? (
            <span className="flex shrink-0 items-center gap-1 font-mono tabular-nums text-ink-subtle">
              <ArrowPathRoundedSquareIcon aria-hidden="true" className="size-3" />
              <span className="sr-only">Resets</span>
              <time dateTime={window.resetsAt} title={`Resets ${dateTime(window.resetsAt)}`}>
                {resetWhen(window.resetsAt, now)}
              </time>
            </span>
          ) : null}
        </p>
        {minutes !== null ? (
          <p
            className="text-warning-ink"
            title={
              window.burnPercentPerMinute != null
                ? `Recent burn: ${window.burnPercentPerMinute.toFixed(1)}%/min`
                : undefined
            }
          >
            At this rate, limit in ~{minutes} min
          </p>
        ) : null}
      </div>
    );
  });
}

/**
 * One quiet line: "Updated 2 min ago", ticking, the exact time (and a routine note) on hover, "Out of date" once it
 * is, and "Checking again after" while paused.
 */
function DetailsFooter({
  item,
  now,
  note,
}: {
  item: harnessTools.HarnessUsage;
  now: number;
  note: string | null;
}) {
  const age = item.status !== "unsupported" ? usageAge(item.checkedAt, now) : null;
  const parts: ReactNode[] = [];
  if (age && item.checkedAt)
    parts.push(
      <time key="age" dateTime={item.checkedAt} title={note ? `${age.title}. ${note}` : age.title}>
        {age.text}
      </time>,
    );
  if (age?.outOfDate)
    parts.push(
      <span key="old" className="text-warning-ink">
        Out of date
      </span>,
    );
  if (item.retryAt)
    parts.push(
      <span key="retry">
        Checking again after <time dateTime={item.retryAt}>{time(item.retryAt)}</time>
      </span>,
    );
  if (parts.length === 0) return null;
  return (
    <p className="text-ink-subtle">
      {parts.flatMap((part, index) => (index === 0 ? [part] : [" · ", part]))}
    </p>
  );
}

/**
 * One of the person's other accounts with the harness: its name after a grey dot (the one in use has a green one), its
 * state at the end, then its bars. Its age, when it ran out and its note are on hover. A pause in checking isn't
 * shown: an account not in use has nothing to act on there (decided 2026-11-14).
 */
function AccountUsage({
  harness,
  account,
  index,
  now,
  spaceId,
}: {
  harness: string;
  account: harnessTools.HarnessAccountUsage;
  index: number;
  now: number;
  spaceId: string;
}) {
  const name = accountUsageName(account, index);
  const limited =
    account.limitedUntil && Date.parse(account.limitedUntil) > now ? account.limitedUntil : null;
  const age = usageAge(account.checkedAt, now);
  const title = [
    accountUsageTitle(account, index),
    age ? `${age.text}${age.outOfDate ? ", out of date" : ""}` : null,
    account.note && !needsSignIn(account) ? account.note : null,
  ]
    .filter(Boolean)
    .join(". ");
  let state: ReactNode = null;
  if (needsSignIn(account)) {
    const said = account.status === "expired" ? "Sign-in expired." : "Signed out.";
    state = (
      <>
        <span className="sr-only">{said}</span>
        <SignInBadge spaceId={spaceId} title={said} />
      </>
    );
  } else if (limited) {
    state = (
      <WidgetBadge
        tone="warning"
        icon={<ExclamationTriangleIcon />}
        title={`Out of usage until ${dateTime(limited)}`}
      >
        Limited
      </WidgetBadge>
    );
  } else if (account.stale) {
    state = (
      <WidgetIcon tone="warning" label={`Couldn't refresh${account.note ? `: ${account.note}` : ""}`}>
        <ExclamationTriangleIcon />
      </WidgetIcon>
    );
  } else if (account.windows.length === 0 && account.note) {
    state = (
      <WidgetBadge icon={<InformationCircleIcon />} title={account.note}>
        No data
      </WidgetBadge>
    );
  }
  return (
    <li aria-current={account.active ? "true" : undefined}>
      <WidgetRow>
        <span className="flex min-w-0 flex-1 items-center gap-1.5 pl-1 text-ink-subtle" title={title}>
          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-ink-subtle" />
          <span className="min-w-0 truncate">{name}</span>
        </span>
        {account.billsExtra ? (
          <WidgetIcon label="Bills extra usage">
            <BanknotesIcon />
          </WidgetIcon>
        ) : null}
        {state}
      </WidgetRow>
      {account.windows.length > 0 ? (
        <UsageBars harness={`${harness} ${name}`} item={account} now={now} />
      ) : null}
    </li>
  );
}
