import { ArrowPathIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError, HARNESS_CATALOGUE, installsPinnedVersion, type Space } from "@turnpanel/api";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { useSession } from "../auth/session";
import { Button } from "../design/button";
import { copyText } from "../design/clipboard";
import { Select } from "../design/controls";
import { relativeTime } from "../design/format";
import { Callout, ConfirmDialog, Group, Loaded, SettingsSkeleton, type Tone } from "../design/kit";
import { StatusDot } from "../design/status-dot";
import { Tip } from "../design/tip";
import { HarnessSignInButton } from "../harnesses/HarnessLogin";
import { HarnessLogo } from "../harnesses/HarnessLogo";
import { type HarnessInfo, loginWords, myAccount, needsSignIn } from "../harnesses/harness";
import { useSpace } from "../spaces/SpaceLayout";

type Step = "install" | "update" | "reinstall";

const WORKING_WORDS: Record<Step, string> = {
  install: "Installing",
  update: "Updating",
  reinstall: "Reinstalling",
};

/** Where an install comes from, said before it runs: the package and version, or the vendor's script. */
function sourceWords(id: string): string {
  const entry = HARNESS_CATALOGUE.find((h) => h.id === id);
  if (!entry) return "the catalogue's pinned version";
  if (entry.install.kind === "npm")
    return `the npm package ${entry.install.package}@${entry.install.version}`;
  if (entry.install.kind === "vendor_script") {
    let host = entry.install.url;
    try {
      host = new URL(entry.install.url).host;
    } catch {
      // Keep the whole address when it isn't a URL.
    }
    return `the vendor's installer script from ${host}, which installs its latest version (tested with ${entry.install.version})`;
  }
  return "the base image";
}

/** What installing gives: the pinned version, or a vendor script's latest. */
function installsWords(id: string, pinned: string): string {
  const entry = HARNESS_CATALOGUE.find((h) => h.id === id);
  return entry && !installsPinnedVersion(entry)
    ? `Installs the latest (tested with ${pinned})`
    : `Installs ${pinned}`;
}

/** Seconds since `active` turned on, once a second. */
function useElapsed(active: boolean): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!active) {
      setSeconds(0);
      return;
    }
    const timer = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return seconds;
}

const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

function status(
  h: HarnessInfo,
  signedOut: boolean,
): { word: string; look: "ok" | "attention" | "failed" | "off"; tone: Tone } {
  if (!h.installed) return { word: "Not installed", look: "off", tone: "neutral" };
  if (h.health.state === "broken") return { word: "Broken", look: "failed", tone: "danger" };
  if (h.updateAvailable) return { word: "Update available", look: "attention", tone: "warning" };
  if (signedOut) return { word: "Needs sign-in", look: "attention", tone: "warning" };
  return { word: "Ready", look: "ok", tone: "success" };
}

export function ToolCard({
  h,
  spaceId,
  onSignedIn,
  space: given,
}: {
  h: HarnessInfo;
  spaceId: string;
  onSignedIn?: () => void;
  /** The space, where the card is shown outside a space's pages (Director's setup); else the route's space. */
  space?: Space;
}) {
  const client = useQueryClient();
  const routed = useSpace() as Space | undefined;
  const space = (given ?? routed) as Space;
  const can = useCan(space);
  const me = useSession().data;
  const navigate = useNavigate();
  const refresh = () => client.invalidateQueries({ queryKey: toolKey("harnesses.list", spaceId) });
  // Another version may list other models: the picker asks again rather than keep the list from before.
  const refreshInstall = () => {
    void refresh();
    void client.invalidateQueries({ queryKey: toolKey("harnesses.models", spaceId, { harness: h.id }) });
  };
  const install = useToolMutation("harnesses.install", { space: spaceId, onSuccess: refreshInstall });
  const update = useToolMutation("harnesses.update", { space: spaceId, onSuccess: refreshInstall });
  const remove = useToolMutation("harnesses.remove", { space: spaceId, onSuccess: refreshInstall });
  const reinstall = useToolMutation("harnesses.reinstall", {
    space: spaceId,
    onSettled: refreshInstall,
  });
  const check = useToolMutation("harnesses.check", { space: spaceId, onSuccess: () => void refresh() });
  const setChannel = useToolMutation("harnesses.setChannel", {
    space: spaceId,
    onSuccess: () => void refresh(),
  });
  const [asking, setAsking] = useState<Step | "remove" | null>(null);
  const [last, setLast] = useState<Step | null>(null);
  const working: Step | null = install.isPending
    ? "install"
    : update.isPending
      ? "update"
      : reinstall.isPending
        ? "reinstall"
        : null;
  const checking = check.isPending;
  // An install nobody has checked since the server started is checked once when its card is shown.
  const checkOnce = h.installed && !h.builtIn && h.health.state === "unchecked";
  const { mutate: runCheck } = check;
  useEffect(() => {
    if (checkOnce) runCheck({ harness: h.id });
  }, [checkOnce, runCheck, h.id]);
  const elapsed = useElapsed(working !== null);
  const signedOut = h.installed && me ? needsSignIn(h, me.id) : false;
  const others = h.logins.filter((l) => l.personId !== me?.id);
  const signedInAs = h.installed && me ? myAccount(h, me.id) : null;
  const look = status(h, signedOut);
  const mode = h.permissionModes.find((m) => m.id === h.permissionMode);
  const failure = last ? { install, update, reinstall }[last].error : null;
  const installLog = failure instanceof ApiError ? failure.details?.installLog : undefined;
  const step = (kind: Step) => {
    setAsking(null);
    setLast(kind);
    ({ install, update, reinstall })[kind].mutate({ harness: h.id });
  };

  // A quiet line under the name: what is installed, or what an install would bring. Nothing says "unknown".
  const availableVersion = h.channel === "latest" ? h.latestVersion : h.pinnedVersion;
  const facts = [
    h.builtIn ? "Built in" : null,
    h.installed && h.version ? `Version ${h.version}` : null,
    h.installed && h.updateAvailable && availableVersion ? `${availableVersion} available` : null,
    !h.installed && h.pinnedVersion ? installsWords(h.id, h.pinnedVersion) : null,
    h.installed && h.installedAt && !h.builtIn ? `Installed ${relativeTime(h.installedAt)}` : null,
  ].filter((f): f is string => Boolean(f));
  const account = [
    me ? (h.loginFlow === "none" ? "No sign-in required" : loginWords(h, me.id, { account: false })) : null,
    others.length > 0
      ? `${others.filter((l) => l.state === "signed_in").length} of ${others.length} others signed in`
      : null,
  ].filter((f): f is string => Boolean(f));
  const details = h.installed
    ? [
        account.length > 0 ? { term: "Sign-in", value: account.join(" · ") } : null,
        // On a line of its own, so a long address truncates by itself and shows whole on hover.
        signedInAs ? { term: "Account", value: signedInAs } : null,
        mode ? { term: "New jobs", value: `Start in ${mode.label}` } : null,
      ].filter((d): d is { term: string; value: string } => d !== null)
    : [];
  // Which release stream an npm-installed harness follows. Only recording the choice; the Update button installs.
  const showChannel = h.installed && h.offersLatest;
  const mayChoose = showChannel && can("harnesses.setChannel");
  const chooseChannel = (channel: "pinned" | "latest") => {
    if (channel === h.channel) return;
    setChannel.mutate(
      { harness: h.id, channel },
      {
        // Back to the tested version also installs it, so it is one step.
        onSuccess: (info) => {
          if (channel === "pinned" && info.updateAvailable) step("update");
        },
      },
    );
  };
  const mayInstall = !h.installed && can("harnesses.install");
  const mayUpdate = h.installed && h.updateAvailable && can("harnesses.update");
  const mayRemove = h.installed && !h.builtIn && can("harnesses.remove");
  const mayReinstall = h.installed && !h.builtIn && can("harnesses.reinstall");
  const broken = h.installed && h.health.state === "broken";
  const signIn = h.installed && h.loginFlow !== "none" && me && can("harnesses.login");

  return (
    <li className="flex flex-col rounded-md bg-well">
      <div className="flex flex-col gap-3 p-3">
        <div className="flex items-center gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-sheet text-ink">
            <HarnessLogo id={h.id} label={h.label} className="size-5" />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <h3 className="truncate text-ui font-semibold text-ink">{h.label}</h3>
            {facts.length > 0 ? (
              <p className="truncate text-micro text-ink-subtle" title={facts.join(" · ")}>
                {facts.join(" · ")}
              </p>
            ) : null}
          </div>
          {/* The status keeps the top right corner of every card, whatever the name. */}
          <span className="inline-flex shrink-0 items-center gap-1.5 self-start rounded-full bg-sheet px-2 py-0.5 text-micro font-medium text-ink-muted">
            <StatusDot look={working ? "running" : look.look} small />
            {working ? WORKING_WORDS[working] : look.word}
          </span>
        </div>
        {details.length > 0 ? (
          <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 border-t border-line pt-3 text-micro">
            {details.map((d) => (
              <div key={d.term} className="contents">
                <dt className="text-ink-subtle">{d.term}</dt>
                <dd className="m-0 truncate text-ink-muted" title={d.value}>
                  {d.value}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
        {showChannel ? (
          <div className="flex flex-col gap-1 border-t border-line pt-3 text-micro">
            <div className="flex items-center justify-between gap-3">
              <span className="text-ink-subtle">Release</span>
              {mayChoose ? (
                <Select
                  size="sm"
                  width="w-44"
                  label={`Release channel for ${h.label}`}
                  value={h.channel}
                  options={[
                    { value: "pinned", label: "Tested version" },
                    { value: "latest", label: "Latest release" },
                  ]}
                  disabled={setChannel.isPending || working !== null}
                  onValueChange={chooseChannel}
                />
              ) : (
                <span className="text-ink-muted">
                  {h.channel === "latest" ? "Latest release" : "Tested version"}
                </span>
              )}
            </div>
            {h.channel === "latest" ? (
              <p className="m-0 text-ink-subtle">
                Latest release, not tested with TurnPanel.{" "}
                {h.latestVersion ? `Newest: ${h.latestVersion}` : "Couldn't look up the newest release."}
              </p>
            ) : null}
            {setChannel.error ? (
              <Callout tone="danger" role="alert">
                {setChannel.error.message}
              </Callout>
            ) : null}
          </div>
        ) : null}
        {working ? (
          <div role="status" className="flex flex-col gap-2">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-line">
              <div className="h-full w-full animate-pulse rounded-full bg-[var(--color-splash)] motion-reduce:animate-none" />
            </div>
            <p className="text-micro text-ink-subtle">
              {WORKING_WORDS[working]} {h.label} from {sourceWords(h.id)}. This takes a minute or two.{" "}
              {clock(elapsed)}
            </p>
          </div>
        ) : null}
        {broken && !working && !failure ? (
          <Callout tone="danger" role="alert" title={`${h.label} doesn't run in this space`}>
            <span className="flex flex-col items-start gap-2">
              {h.health.problem ? (
                <span className="max-h-40 w-full overflow-auto whitespace-pre-wrap break-words font-mono text-micro">
                  {h.health.problem}
                </span>
              ) : null}
              {h.builtIn ? (
                <span className="text-micro">
                  {h.label} comes with TurnPanel. Updating TurnPanel, or this space's base image, repairs it.
                </span>
              ) : mayReinstall ? (
                <Button size="sm" variant="tonal" onClick={() => setAsking("reinstall")}>
                  Reinstall
                </Button>
              ) : (
                <span className="text-micro">Ask a space admin to reinstall it from this page.</span>
              )}
            </span>
          </Callout>
        ) : null}
        {failure && !working ? (
          <Callout tone="danger" role="alert" title={`${WORKING_WORDS[last ?? "install"]} ${h.label} failed`}>
            <span className="flex flex-col items-start gap-2">
              <span>
                {typeof installLog === "string" ? failure.message.split("\n", 1)[0] : failure.message}
              </span>
              {typeof installLog === "string" ? (
                <span className="max-h-40 w-full overflow-auto whitespace-pre-wrap break-words font-mono text-micro">
                  {installLog}
                </span>
              ) : null}
              <span className="flex flex-wrap gap-1">
                <Button size="sm" variant="ghost" onClick={() => step(last ?? "install")}>
                  Try again
                </Button>
                {typeof installLog === "string" ? (
                  <Button size="sm" variant="ghost" onClick={() => void copyText(installLog, "Install log")}>
                    Copy log
                  </Button>
                ) : null}
              </span>
            </span>
          </Callout>
        ) : null}
        {remove.error && asking !== "remove" ? (
          <Callout tone="danger" role="alert">
            {remove.error.message}
          </Callout>
        ) : null}
      </div>
      {signIn || mayInstall || mayUpdate || h.installed ? (
        <div className="flex items-center gap-1 border-t border-line px-3 py-2">
          {signIn ? (
            <HarnessSignInButton
              size="sm"
              variant={signedOut ? "tonal" : "ghost"}
              label={signedOut ? "Sign in" : "Account"}
              aria-label={signedOut ? `Sign in to ${h.label}` : `${h.label} account`}
              spaceId={spaceId}
              spaceName={space.name}
              harness={h}
              onSignedIn={onSignedIn}
              onStartJob={() => navigate(`/spaces/${spaceId}/jobs/new?harness=${encodeURIComponent(h.id)}`)}
            />
          ) : null}
          {mayInstall ? (
            <Button
              size="sm"
              variant="tonal"
              disabled={working !== null}
              onClick={() => setAsking("install")}
            >
              {working === "install" ? "Installing" : "Install"}
            </Button>
          ) : null}
          {mayUpdate ? (
            <Button size="sm" variant="tonal" disabled={working !== null} onClick={() => setAsking("update")}>
              {working === "update" ? "Updating" : "Update"}
            </Button>
          ) : null}
          <span className="ml-auto flex items-center gap-1">
            {h.installed ? (
              <Tip label={`Check ${h.label} again`} side="top">
                <button
                  type="button"
                  aria-label={`Check ${h.label} again`}
                  disabled={checking || working !== null}
                  onClick={() => (h.builtIn ? void refresh() : check.mutate({ harness: h.id }))}
                  className="inline-flex size-8 items-center justify-center rounded-sm text-ink-muted transition-colors duration-100 hover:bg-wash hover:text-ink disabled:opacity-50 coarse:size-11"
                >
                  <ArrowPathIcon
                    aria-hidden="true"
                    className={`size-4 ${checking ? "motion-safe:animate-spin" : ""}`}
                  />
                </button>
              </Tip>
            ) : null}
            {mayReinstall && !broken ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={working !== null}
                onClick={() => setAsking("reinstall")}
              >
                Reinstall
              </Button>
            ) : null}
            {mayRemove ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={working !== null}
                onClick={() => setAsking("remove")}
              >
                Remove
              </Button>
            ) : null}
          </span>
        </div>
      ) : null}
      <ConfirmDialog
        open={asking === "install" || asking === "update" || asking === "reinstall"}
        onOpenChange={(o) => !o && setAsking(null)}
        title={`${asking === "update" ? "Update" : asking === "reinstall" ? "Reinstall" : "Install"} ${h.label}?`}
        confirmLabel={asking === "update" ? "Update" : asking === "reinstall" ? "Reinstall" : "Install"}
        onConfirm={() => asking && asking !== "remove" && step(asking)}
      >
        {asking === "reinstall" ? (
          <p>
            This deletes {h.label}'s install folder in this space and installs it again from scratch, from{" "}
            {sourceWords(h.id)}. It repairs an install that stopped working. Members stay signed in.
          </p>
        ) : (
          <p>
            This runs {sourceWords(h.id)} in this space and puts {h.label} on its data disk, so it stays
            across image updates. It needs the space's network to reach the source.
          </p>
        )}
        {asking === "update" || asking === "reinstall" ? (
          <p>Running jobs keep the old version until they restart.</p>
        ) : null}
      </ConfirmDialog>
      <ConfirmDialog
        open={asking === "remove"}
        onOpenChange={(o) => !o && setAsking(null)}
        title={`Remove ${h.label}?`}
        confirmLabel="Remove"
        danger
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => remove.mutate({ harness: h.id }, { onSuccess: () => setAsking(null) })}
      >
        <p>
          Members' sign-ins stay in their home folders. Jobs that use it can't be resumed until it is
          installed again.
        </p>
      </ConfirmDialog>
    </li>
  );
}

/** Each supported harness: its version, update, install progress, and the person's own sign-in (screens.md §5). */
export function ToolsSettings() {
  const space = useSpace();
  const client = useQueryClient();
  const harnesses = useTool("harnesses.list", {}, { space: space.id });
  const check = useToolMutation("harnesses.check", { space: space.id });
  const [checkingAll, setCheckingAll] = useState(false);
  const checkAll = async () => {
    setCheckingAll(true);
    try {
      const installed = (harnesses.data?.items ?? []).filter((h) => h.installed && !h.builtIn);
      // One failing check doesn't stop the others; each card shows its own result.
      await Promise.allSettled(installed.map((h) => check.mutateAsync({ harness: h.id })));
    } finally {
      await client.invalidateQueries({ queryKey: toolKey("harnesses.list", space.id) });
      setCheckingAll(false);
    }
  };
  return (
    <Group
      title="Installed in this space"
      note="Installed per space. Your sign-ins are yours alone; most count in every space."
      actions={
        <Button
          size="sm"
          variant="ghost"
          disabled={harnesses.isFetching || checkingAll}
          onClick={() => void checkAll()}
        >
          {harnesses.isFetching || checkingAll ? "Checking" : "Check all"}
        </Button>
      }
    >
      <Loaded
        query={harnesses}
        label="Loading harnesses"
        skeleton={<SettingsSkeleton label="Loading harnesses" rows={3} />}
      >
        {(d) => (
          <ul aria-label="Harnesses" className="m-0 flex list-none flex-col gap-2 p-0">
            {d.items.map((h) => (
              <ToolCard key={h.id} h={h} spaceId={space.id} />
            ))}
          </ul>
        )}
      </Loaded>
    </Group>
  );
}
