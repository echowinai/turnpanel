import { CheckIcon, ChevronDownIcon, ShieldCheckIcon, SparklesIcon } from "@heroicons/react/24/outline";
import type { Job } from "@turnpanel/api";
import { DropdownMenu } from "radix-ui";
import {
  type ComponentType,
  type ReactNode,
  type SVGProps,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { ToolOutput } from "../api/tools";
import type { JobPermission } from "../composer/job-slots";
import { PersonAvatar } from "../design/avatar";
import { floatLayer, menuItem } from "../design/button";
import { formatTokens, pluralise } from "../design/format";
import { HarnessLogo } from "../harnesses/HarnessLogo";
import type { HarnessInfo } from "../harnesses/harness";
import { useModelName } from "../models/useModelName";
import type { JobOwner } from "../sidebar/JobRow";
import { between, formatDuration } from "./format";
import { AccountPillMenu, FolderPillMenu, PermissionPillMenu, pillClass } from "./JobToolbarMenus";
import { resumeContext } from "./resume-context";
import type { Snapshot } from "./transcript";

type Icon = ComponentType<SVGProps<SVGSVGElement>>;
type SavedAccount = ToolOutput<"accounts.list">["items"][number];

/** Your other accounts with the job's harness, to switch to from the account pill (harnesses.md §6). */
export interface AccountSwitch {
  /** Every account, the one in use marked `active`. Only given with two or more. */
  items: readonly SavedAccount[];
  onSwitch: (accountId: string) => void;
  busy: boolean;
}

/** The other harnesses a job can switch to from its harness pill (jobs.md section 5c). */
export interface HarnessSwitch {
  /** Installed harnesses other than the job's own. */
  options: Pick<HarnessInfo, "id" | "label">[];
  /** Why it can't switch right now (a turn is running, it is archived), or null. */
  blocked: string | null;
  onPick: (harnessId: string) => void;
}

/**
 * The bar under a job's title (screens.md §2, the job view): one line that never wraps, with what the job runs on as
 * a few small pills (the harness with its model and options, whose account, the permission mode, the folder). The
 * account and folder truncate; the harness (its model capped in length) and the permission mode keep their words. Past that the line scrolls
 * sideways (`ScrollLine`). What the job has used
 * sits in the title row (`JobStats`), except in the compact form, which ends with it. Anything with nothing to say
 * is left out.
 */
export function JobToolbar({
  job,
  snapshot,
  harnessId,
  harness,
  owner,
  personId,
  onSignIn,
  lead,
  compact = false,
  switchHarness,
  permission,
  accounts,
  onOpenFolder,
}: {
  job: Job | null | undefined;
  snapshot: Snapshot;
  harnessId: string;
  harness: HarnessInfo | undefined;
  owner: JobOwner | undefined;
  personId: string;
  /** Opens the sign-in dialog, offered when the job is yours and you are signed out of its harness. */
  onSignIn?: (() => void) | undefined;
  /** Drawn first: the job's state. */
  lead?: ReactNode;
  /**
   * The phone form: one line that never wraps, with what matters while reading (the model, anything that needs
   * you, the permission shield where it can be changed, the stats). Who owns the job, the folder and an ordinary
   * permission mode that can't be changed are left to the wide form.
   */
  compact?: boolean;
  /** Makes the harness pill a menu for switching the job to another harness. */
  switchHarness?: HarnessSwitch | undefined;
  /**
   * The job's permission rule (`useJobPermission`): with `onChange` the mode pill is a menu for changing it, as the
   * composer's shield is; without, it is the plain pill.
   */
  permission?: JobPermission | undefined;
  /** Makes your account pill a menu for switching between your accounts with the harness. */
  accounts?: AccountSwitch | undefined;
  /** Opens the job's folder in Files, offered in the folder pill's menu. */
  onOpenFolder?: (() => void) | undefined;
}) {
  const label = harness?.label ?? harnessId;
  const model = useModelName(job?.spaceId ?? "", harnessId, snapshot.model ?? job?.model ?? null);
  const options = optionWords(snapshot.modelOptions ?? job?.modelOptions ?? null);
  const modeId = snapshot.permissionMode ?? job?.permissionMode ?? null;
  const mode = modeId ? (harness?.permissionModes?.find((m) => m.id === modeId) ?? null) : null;
  const account = accountOf(harness, owner, personId);
  const stats = useJobStats(snapshot, harnessId);
  const jobId = job?.id ?? "";
  const changeMode = permission?.onChange;
  const modePill = (small: boolean) =>
    mode && changeMode && harness ? (
      <PermissionPillMenu
        modes={harness.permissionModes}
        mode={mode}
        permission={{ ...permission, onChange: changeMode }}
        confirmScope={`job:${jobId}`}
        compact={small}
      />
    ) : null;
  const byDirector = job?.origin?.kind === "director";
  const switchAccount = account && !account.signedOut && owner?.you && accounts && accounts.items.length > 1;

  if (compact) {
    const line = stats.map((st) => st.text);
    return (
      <ScrollLine className="gap-2">
        {lead}
        {harnessId ? (
          <HarnessMenu
            label={label}
            model={model}
            switchHarness={switchHarness}
            trigger="inline-flex min-w-[3.5rem] shrink items-center gap-1 rounded-sm hover:text-ink"
          >
            <span
              title={`${label}${model ? `, ${[model, ...options].join(", ")}` : ""}`}
              className="inline-flex min-w-[3.5rem] shrink items-center gap-1 whitespace-nowrap"
            >
              <HarnessLogo id={harnessId} label={label} className="size-3.5 shrink-0 text-ink" />
              <span className="truncate">{model ?? label}</span>
            </span>
          </HarnessMenu>
        ) : null}
        {byDirector ? (
          <span
            title="Started by Director"
            className="inline-flex shrink-0 items-center gap-1 text-ink-muted"
          >
            <SparklesIcon aria-hidden="true" className="size-3.5" />
            Started by Director
          </span>
        ) : null}
        {account?.signedOut && onSignIn ? (
          <button
            type="button"
            onClick={onSignIn}
            title={account.title}
            className="shrink-0 rounded-full px-1.5 font-semibold text-warning-ink hover:bg-wash"
          >
            Sign in
          </button>
        ) : null}
        {modePill(true) ??
          (mode?.risk === "high" ? (
            <span
              title={`Permission mode: ${mode.label}. ${mode.description}`}
              className="shrink-0 text-warning-ink"
            >
              <ShieldCheckIcon aria-label={`Permission mode: ${mode.label}`} className="size-3.5" />
            </span>
          ) : null)}
        {line.length > 0 ? (
          <span
            title={stats.map((st) => st.title).join(". ")}
            className="ml-auto min-w-[3rem] shrink-[3] truncate whitespace-nowrap text-ink-subtle tabular-nums"
          >
            {line.join(" · ")}
          </span>
        ) : null}
      </ScrollLine>
    );
  }

  return (
    <ScrollLine className="gap-1.5">
      {lead}
      {harnessId ? (
        <HarnessMenu
          label={label}
          model={model}
          switchHarness={switchHarness}
          trigger="inline-flex shrink-0 rounded-full hover:[&>span]:bg-wash"
        >
          <Pill title={`${label}${model ? `, ${[model, ...options].join(", ")}` : ""}`} tone="accent" fixed>
            <HarnessLogo id={harnessId} label={label} className="size-3.5 shrink-0 text-accent-deep" />
            <span className="shrink-0 font-medium text-accent-deep">{label}</span>
            {model ? (
              <>
                <Dot />
                <span className="min-w-0 max-w-[16ch] truncate text-ink">{model}</span>
              </>
            ) : null}
            {options.length > 0 ? (
              <>
                <Dot />
                <span className="shrink-0 text-ink-subtle">{options.join(" · ")}</span>
              </>
            ) : null}
            {switchHarness ? <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0" /> : null}
          </Pill>
        </HarnessMenu>
      ) : null}
      {account && switchAccount && harness ? (
        <AccountPillMenu
          harnessLabel={harness.label}
          text={account.text}
          title={account.title}
          avatar={
            owner ? <PersonAvatar name={owner.name} id={owner.id} image={owner.image} size="2xs" /> : null
          }
          accounts={accounts.items}
          onSwitch={accounts.onSwitch}
          busy={accounts.busy}
        />
      ) : account ? (
        <Pill
          title={account.title}
          tone={account.signedOut ? "warning" : undefined}
          className="min-w-[4.5rem] shrink"
        >
          {owner ? <PersonAvatar name={owner.name} id={owner.id} image={owner.image} size="2xs" /> : null}
          <span className="truncate">{account.text}</span>
          {account.signedOut && onSignIn ? (
            <button
              type="button"
              onClick={onSignIn}
              className="-mr-1 rounded-full px-1.5 font-semibold text-accent-deep hover:bg-wash"
            >
              Sign in
            </button>
          ) : null}
        </Pill>
      ) : null}
      {byDirector ? (
        <Pill icon={SparklesIcon} title="Started by Director" fixed>
          <span>Started by Director</span>
        </Pill>
      ) : null}
      {modePill(false) ??
        (mode ? (
          <Pill
            icon={ShieldCheckIcon}
            title={`Permission mode: ${mode.label}. ${mode.description}`}
            tone={mode.risk === "high" ? "warning" : undefined}
            fixed
          >
            <span>{mode.label}</span>
          </Pill>
        ) : null)}
      {job?.workdir ? <FolderPillMenu path={job.workdir} onOpen={onOpenFolder} /> : null}
    </ScrollLine>
  );
}

/**
 * The toolbar's one line. Once its pills have shrunk as far as they go, it scrolls sideways (a swipe, a trackpad, or
 * a mouse wheel, which turns sideways here while there is somewhere to go) with no bar, and fades out at each edge
 * that has more beyond it.
 */
function ScrollLine({ className, children }: { className: string; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const [edges, setEdges] = useState({ start: false, end: false });
  const measure = () => {
    const el = ref.current;
    if (!el) return;
    const start = el.scrollLeft > 1;
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdges((was) => (was.start === start && was.end === end ? was : { start, end }));
  };
  // What the line holds changes with the job (a model's name, a signed-out account), so it measures on every render.
  useLayoutEffect(measure);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    resize?.observe(el);
    const wheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      const room = e.deltaY > 0 ? el.scrollWidth - el.clientWidth - el.scrollLeft : el.scrollLeft;
      if (room <= 1) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener("scroll", measure, { passive: true });
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      resize?.disconnect();
      el.removeEventListener("scroll", measure);
      el.removeEventListener("wheel", wheel);
    };
  }, []);
  const fade = (on: boolean) => (on ? "transparent, black 1.5rem" : "black, black");
  const mask =
    edges.start || edges.end
      ? `linear-gradient(to right, ${fade(edges.start)}, black calc(100% - 1.5rem), ${edges.end ? "transparent" : "black"})`
      : undefined;
  return (
    <section
      ref={ref}
      aria-label="Job details"
      data-overflow-start={edges.start || undefined}
      data-overflow-end={edges.end || undefined}
      style={mask ? { maskImage: mask, WebkitMaskImage: mask } : undefined}
      className={`flex h-6 min-w-0 flex-nowrap items-center overflow-x-auto overflow-y-hidden overscroll-x-contain text-micro text-ink-muted [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${className}`}
    >
      {children}
    </section>
  );
}

/**
 * What a job has used so far, as short words with the detail in each one's tooltip: the context reading, turns,
 * time worked, tokens and cost. Anything with nothing to say is left out.
 */
function useJobStats(snapshot: Snapshot, harnessId: string) {
  const context = useContextReading(harnessId, snapshot);
  // What the view holds, and what came before it when only the latest part is loaded (ticket #112).
  const earlier = snapshot.earlier;
  const turnCount = Object.keys(snapshot.turns).length + (earlier?.turns ?? 0);
  const worked = Object.values(snapshot.turns).reduce(
    (sum, t) => sum + Math.max(0, between(t.startedAt, t.endedAt ?? new Date().toISOString()) ?? 0),
    earlier?.workedMs ?? 0,
  );
  const usage = earlier
    ? {
        inputTokens: snapshot.usage.inputTokens + earlier.inputTokens,
        outputTokens: snapshot.usage.outputTokens + earlier.outputTokens,
        cachedInputTokens: snapshot.usage.cachedInputTokens + earlier.cachedInputTokens,
        costUsd:
          snapshot.usage.costUsd === null && earlier.costUsd === null
            ? null
            : (snapshot.usage.costUsd ?? 0) + (earlier.costUsd ?? 0),
      }
    : snapshot.usage;
  const totalTokens = usage.inputTokens + usage.outputTokens;

  return [
    context?.short ? { key: "context", text: context.short, title: context.title } : null,
    turnCount > 0 ? { key: "turns", text: pluralise(turnCount, "turn"), title: "Turns so far" } : null,
    worked > 0
      ? { key: "time", text: formatDuration(worked), title: "Time the harness spent working" }
      : null,
    totalTokens > 0
      ? {
          key: "tokens",
          text: `${formatTokens(totalTokens)} tok`,
          title: `Tokens: ${usage.inputTokens} in, ${usage.outputTokens} out${usage.cachedInputTokens ? `, ${usage.cachedInputTokens} of the input cached` : ""}`,
        }
      : null,
    usage.costUsd !== null
      ? { key: "cost", text: `$${usage.costUsd.toFixed(2)}`, title: "Cost so far, as the harness reports it" }
      : null,
  ].filter((x) => x !== null);
}

/**
 * The stats as one quiet run, for the job's title row on a wide screen, where there is room the toolbar's line
 * doesn't have. It takes at most half the row, so the title always keeps the rest, and truncates past that.
 */
export function JobStats({ snapshot, harnessId }: { snapshot: Snapshot; harnessId: string }) {
  const stats = useJobStats(snapshot, harnessId);
  if (stats.length === 0) return null;
  return (
    <span className="min-w-0 max-w-[50%] shrink truncate whitespace-nowrap text-micro text-ink-subtle tabular-nums">
      {stats.map((stat, i) => (
        <span key={stat.key}>
          {i > 0 ? <Dot /> : null}
          <span title={stat.title}>{stat.text}</span>
        </span>
      ))}
    </span>
  );
}

/**
 * The last reported context fill (Claude Code and Codex), with its cache estimate and age in the tooltip. Read
 * again every 15 seconds, so the age and the cache estimate keep up while the job sits idle.
 */
function useContextReading(harnessId: string, snapshot: Snapshot) {
  const [clock, setClock] = useState(Date.now);
  const shows = harnessId === "claude-code" || harnessId === "codex";
  useEffect(() => {
    if (!shows) return;
    const timer = setInterval(() => setClock(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [shows]);
  const reading = resumeContext(harnessId, snapshot, clock);
  if (!reading) return null;
  const idle = reading.idle
    ? `Model activity ${reading.idle === "less than 1 min" ? "just now" : `${reading.idle} ago`}`
    : null;
  return { short: reading.short, title: [reading.size, reading.cache, idle].filter(Boolean).join(". ") };
}

function Dot() {
  return (
    <span aria-hidden="true" className="px-1 text-ink-subtle/70">
      ·
    </span>
  );
}

/** One fact about the job, as a quiet rounded pill: an icon or mark, then words. */
/**
 * The harness pill, as a menu when the job can switch harness: the job's own harness ticked, then each other
 * installed harness, which switches the job to it. Without `switchHarness` it is the plain pill.
 */
function HarnessMenu({
  label,
  model,
  switchHarness,
  trigger,
  children,
}: {
  label: string;
  model: string | null;
  switchHarness: HarnessSwitch | undefined;
  trigger: string;
  children: ReactNode;
}) {
  if (!switchHarness) return <>{children}</>;
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button type="button" aria-label={`${label}: switch harness`} className={trigger}>
          {children}
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="start"
          sideOffset={6}
          className={`${floatLayer} pop-in z-50 w-64 rounded-md p-1.5`}
        >
          <div className="flex items-start gap-2 px-3 py-2 text-ui">
            <CheckIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-ink" />
            <span className="min-w-0">
              <span className="block font-medium text-ink">{label}</span>
              <span className="block truncate text-micro text-ink-subtle">{model ?? "This job"}</span>
            </span>
          </div>
          {switchHarness.options.length > 0 ? (
            <>
              <DropdownMenu.Separator className="my-1 h-px bg-line" />
              <DropdownMenu.Label className="px-3 pt-1 pb-1 text-micro text-ink-subtle">
                Switch to
              </DropdownMenu.Label>
              {switchHarness.options.map((h) => (
                <DropdownMenu.Item
                  key={h.id}
                  className={menuItem}
                  disabled={switchHarness.blocked !== null}
                  onSelect={() => switchHarness.onPick(h.id)}
                >
                  <HarnessLogo id={h.id} label={h.label} className="size-4 shrink-0 text-ink" />
                  {h.label}
                </DropdownMenu.Item>
              ))}
              {switchHarness.blocked ? (
                <p className="px-3 pt-1 text-micro text-ink-subtle">{switchHarness.blocked}</p>
              ) : null}
            </>
          ) : (
            <p className="px-3 pb-1 text-micro text-ink-subtle">
              Install another harness from Tools to switch this job to it.
            </p>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function Pill({
  icon: I,
  title,
  tone,
  fixed = false,
  className,
  children,
}: {
  icon?: Icon;
  title: string;
  tone?: "warning" | "accent" | undefined;
  /** Keeps its size when the line runs out of room; the others truncate to their icon and a few letters first. */
  fixed?: boolean;
  /** Overrides how it shrinks. */
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      title={title}
      className={pillClass(tone, className ?? (fixed ? "shrink-0" : "min-w-[4.5rem] shrink"))}
    >
      {I ? <I aria-hidden="true" className="size-3.5 shrink-0" /> : null}
      {children}
    </span>
  );
}

/** A model's options as words: "high" for an effort, the option's name for a switch that is on ("fast"). */
function optionWords(options: Readonly<Record<string, string | boolean>> | null): string[] {
  if (!options) return [];
  return Object.entries(options).flatMap(([key, value]) =>
    value === true ? [key] : typeof value === "string" && value ? [value] : [],
  );
}

/**
 * Whose account the job's harness uses: the owner's (harnesses.md §6). Your own shows the account the harness
 * reports; someone else's shows only whose it is, since account names are shown to their owner alone.
 */
function accountOf(
  harness: HarnessInfo | undefined,
  owner: JobOwner | undefined,
  personId: string,
): { text: string; title: string; signedOut: boolean } | null {
  if (!owner) return null;
  if (owner.id === "space")
    return { text: "The space's account", title: "Runs as the space", signedOut: false };
  if (!owner.you) {
    const first = owner.name.split(/\s+/)[0] ?? owner.name;
    return { text: `${first}'s account`, title: `Runs on ${owner.name}'s own account`, signedOut: false };
  }
  if (!harness || harness.loginFlow === "none") {
    return { text: "You", title: "Started by you", signedOut: false };
  }
  const mine = harness.logins?.find((l) => l.personId === personId);
  if (mine?.state === "signed_in") {
    const text = mine.accountLabel ?? "Your account";
    return {
      text,
      title: `Runs on your ${harness.label} account${mine.accountLabel ? `, ${mine.accountLabel}` : ""}`,
      signedOut: false,
    };
  }
  if (mine?.state === "signed_out") {
    return { text: "Signed out", title: `You're signed out of ${harness.label}`, signedOut: true };
  }
  return { text: "Your account", title: `Runs on your ${harness.label} account`, signedOut: false };
}
