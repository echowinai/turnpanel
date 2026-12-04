import { CheckIcon, ChevronDownIcon, FolderIcon, ShieldCheckIcon } from "@heroicons/react/24/outline";
import type { Job } from "@turnpanel/api";
import { DropdownMenu } from "radix-ui";
import type { ComponentType, ReactNode, SVGProps } from "react";
import { PersonAvatar } from "../design/avatar";
import { floatLayer, menuItem } from "../design/button";
import { formatTokens, pluralise } from "../design/format";
import { HarnessLogo } from "../harnesses/HarnessLogo";
import type { HarnessInfo } from "../harnesses/harness";
import { useModelName } from "../models/useModelName";
import type { JobOwner } from "../sidebar/JobRow";
import { between, formatDuration } from "./format";
import type { Snapshot } from "./transcript";

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

/** The other harnesses a job can switch to from its harness pill (jobs.md section 5c). */
export interface HarnessSwitch {
  /** Installed harnesses other than the job's own. */
  options: Pick<HarnessInfo, "id" | "label">[];
  /** Why it can't switch right now (a turn is running, it is archived), or null. */
  blocked: string | null;
  onPick: (harnessId: string) => void;
}

/**
 * The bar under a job's title (screens.md §2, the job view): what the job runs on as a few pills (the harness with
 * its model and options, whose account, the permission mode, the folder) and, at the right, what it has used so far
 * (turns, time worked, tokens, cost) as one quiet line. Anything with nothing to say is left out.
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
   * you, the stats). Who owns the job, the folder and an ordinary permission mode are left to the wide form.
   */
  compact?: boolean;
  /** Makes the harness pill a menu for switching the job to another harness. */
  switchHarness?: HarnessSwitch | undefined;
}) {
  const label = harness?.label ?? harnessId;
  const model = useModelName(job?.spaceId ?? "", harnessId, snapshot.model ?? job?.model ?? null);
  const options = optionWords(snapshot.modelOptions ?? job?.modelOptions ?? null);
  const modeId = snapshot.permissionMode ?? job?.permissionMode ?? null;
  const mode = modeId ? (harness?.permissionModes?.find((m) => m.id === modeId) ?? null) : null;
  const account = accountOf(harness, owner, personId);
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
  const tokens = [
    usage.inputTokens ? `${formatTokens(usage.inputTokens)} in` : null,
    usage.outputTokens ? `${formatTokens(usage.outputTokens)} out` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const stats = [
    turnCount > 0 ? { key: "turns", text: pluralise(turnCount, "turn"), title: "Turns so far" } : null,
    worked > 0
      ? { key: "time", text: formatDuration(worked), title: "Time the harness spent working" }
      : null,
    tokens
      ? {
          key: "tokens",
          text: tokens,
          title: `Tokens: ${usage.inputTokens} in, ${usage.outputTokens} out${usage.cachedInputTokens ? `, ${usage.cachedInputTokens} of the input cached` : ""}`,
        }
      : null,
    usage.costUsd !== null
      ? { key: "cost", text: `$${usage.costUsd.toFixed(2)}`, title: "Cost so far, as the harness reports it" }
      : null,
  ].filter((x) => x !== null);

  if (compact) {
    const total = usage.inputTokens + usage.outputTokens;
    const line = [
      turnCount > 0 ? pluralise(turnCount, "turn") : null,
      worked > 0 ? formatDuration(worked) : null,
      total > 0 ? `${formatTokens(total)} tok` : null,
      usage.costUsd !== null ? `$${usage.costUsd.toFixed(2)}` : null,
    ].filter(Boolean);
    return (
      <section
        aria-label="Job details"
        className="flex h-6 min-w-0 flex-nowrap items-center gap-2 overflow-hidden text-micro text-ink-muted"
      >
        {lead}
        {harnessId ? (
          <HarnessMenu
            label={label}
            model={model}
            switchHarness={switchHarness}
            trigger="inline-flex min-w-0 items-center gap-1 rounded-sm hover:text-ink"
          >
            <span
              title={`${label}${model ? `, ${[model, ...options].join(", ")}` : ""}`}
              className="inline-flex min-w-0 items-center gap-1"
            >
              <HarnessLogo id={harnessId} label={label} className="size-3.5 shrink-0 text-ink" />
              <span className="truncate">{model ?? label}</span>
            </span>
          </HarnessMenu>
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
        {mode?.risk === "high" ? (
          <span
            title={`Permission mode: ${mode.label}. ${mode.description}`}
            className="shrink-0 text-warning-ink"
          >
            <ShieldCheckIcon aria-label={`Permission mode: ${mode.label}`} className="size-3.5" />
          </span>
        ) : null}
        {line.length > 0 ? (
          <span
            title={stats.map((st) => st.title).join(". ")}
            className="ml-auto shrink-0 text-ink-subtle tabular-nums"
          >
            {line.join(" · ")}
          </span>
        ) : null}
      </section>
    );
  }

  return (
    <section
      aria-label="Job details"
      className="flex flex-wrap items-center gap-x-1.5 gap-y-1.5 text-micro text-ink-muted sm:gap-x-2 sm:gap-y-2 sm:text-ui"
    >
      {lead}
      {harnessId ? (
        <HarnessMenu
          label={label}
          model={model}
          switchHarness={switchHarness}
          trigger="inline-flex min-w-0 max-w-full rounded-full hover:[&>span]:bg-wash"
        >
          <Pill title={`${label}${model ? `, ${[model, ...options].join(", ")}` : ""}`} tone="accent">
            <HarnessLogo id={harnessId} label={label} className="size-4 text-accent-deep" />
            <span className="font-medium text-accent-deep">{label}</span>
            {model ? (
              <>
                <Dot />
                <span className="truncate text-ink">{model}</span>
              </>
            ) : null}
            {options.length > 0 ? (
              <>
                <Dot />
                <span className="text-ink-subtle">{options.join(" · ")}</span>
              </>
            ) : null}
            {switchHarness ? <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0" /> : null}
          </Pill>
        </HarnessMenu>
      ) : null}
      {account ? (
        <Pill title={account.title} tone={account.signedOut ? "warning" : undefined}>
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
      {mode ? (
        <Pill
          icon={ShieldCheckIcon}
          title={`Permission mode: ${mode.label}. ${mode.description}`}
          tone={mode.risk === "high" ? "warning" : undefined}
        >
          <span>{mode.label}</span>
        </Pill>
      ) : null}
      {job?.workdir ? (
        <Pill icon={FolderIcon} title={`Folder: ${job.workdir}`}>
          <span className="max-w-[28ch] truncate font-mono text-micro">{job.workdir}</span>
        </Pill>
      ) : null}
      {stats.length > 0 ? (
        <span className="ml-auto inline-flex flex-wrap items-center gap-x-1.5 text-ink-subtle tabular-nums">
          {stats.map((stat, i) => (
            <span key={stat.key} className="inline-flex items-center gap-1.5">
              {i > 0 ? <Dot /> : null}
              <span title={stat.title}>{stat.text}</span>
            </span>
          ))}
        </span>
      ) : null}
    </section>
  );
}

function Dot() {
  return (
    <span aria-hidden="true" className="text-ink-subtle/70">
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
  children,
}: {
  icon?: Icon;
  title: string;
  tone?: "warning" | "accent" | undefined;
  children: ReactNode;
}) {
  return (
    <span
      title={title}
      className={`inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-full border px-2.5 sm:h-7 sm:px-3 ${
        tone === "warning"
          ? "border-[color-mix(in_oklab,var(--color-warning)_34%,transparent)] bg-[color-mix(in_oklab,var(--color-warning)_12%,var(--color-sheet))] text-warning-ink"
          : tone === "accent"
            ? "border-[color-mix(in_oklab,var(--color-accent)_32%,transparent)] bg-[color-mix(in_oklab,var(--color-accent)_10%,var(--color-sheet))] text-accent-deep"
            : "border-line bg-well/80"
      }`}
    >
      {I ? <I aria-hidden="true" className="size-4 shrink-0" /> : null}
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
