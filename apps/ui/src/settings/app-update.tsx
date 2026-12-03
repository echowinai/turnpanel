import { ArrowUpCircleIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useCan } from "../api/capabilities";
import type { ApiClient } from "../api/client";
import { useApi, useTool } from "../api/hooks";
import { useSession } from "../auth/session";
import { Button, IconButton } from "../design/button";
import {
  checkForUpdates,
  type DesktopReleaseChannel,
  inDesktopShell,
  installUpdate,
  shellInfo,
} from "../shell/desktop";
import { type FoundUpdate, UpdateDialog } from "./UpdateDialog";

export const APP_UPDATE_KEY = ["app-update"] as const;
const DAY = 24 * 60 * 60_000;

/**
 * Whether the desktop shell offers a newer version: one answer for the badges and Settings > Updates alike. The
 * shell is asked at launch and then daily, never while the organization has update checks switched off, and a check
 * that fails (no updater in this build, no network) shows nothing rather than an error, as in v1.
 */
export function useAppUpdate(): {
  found: FoundUpdate | null;
  channel?: string;
  desktopChannel?: DesktopReleaseChannel;
  /** `shell`: the desktop app installs it. `server`: the server installs itself (a browser, distribution.md §4.2). */
  kind: "shell" | "server";
  /** The version running now, when the server says. */
  current?: string;
} {
  const can = useCan();
  const signedIn = useSession().data !== undefined;
  const readable = can("settings.get");
  const settings = useTool("settings.get", {}, { enabled: readable });
  const checksOff = settings.data?.updates.checks === false || settings.data?.airGap === true;
  // Wait for the session, since until then nobody can read settings and an "off" would be missed.
  const ready = signedIn && (!readable || settings.isSuccess || settings.isError);
  const shell = inDesktopShell();
  const desktopChannel = settings.data?.variant === "personal" ? settings.data.updates.channel : undefined;
  const update = useQuery({
    queryKey: appUpdateKey(desktopChannel),
    queryFn: async () => (await checkForUpdates(desktopChannel).catch(() => null)) ?? null,
    enabled: shell && ready && !checksOff,
    staleTime: DAY,
    refetchInterval: DAY,
    refetchOnWindowFocus: false,
    retry: false,
  });
  // In a browser the server checks its own channel daily; an admin sees what it found, when it can install it.
  const server = useTool(
    "server.updateStatus",
    {},
    { enabled: !shell && can("server.updateStatus"), staleTime: 60 * 60_000, refetchInterval: 60 * 60_000 },
  );
  const channel = settings.data?.updates.channel;
  if (!shell) {
    const s = server.data;
    const offered = s && s.how === "server" && s.available ? s.available : null;
    return {
      found: offered ? { version: offered.version, notes: offered.notes } : null,
      kind: "server",
      ...(s ? { current: s.current, channel: s.channel } : {}),
    };
  }
  return {
    found: checksOff ? null : (update.data ?? null),
    kind: "shell",
    ...(channel ? { channel } : {}),
    ...(desktopChannel ? { desktopChannel } : {}),
  };
}

/**
 * Asks the server to install `version`, then waits for it to come back running that version and reloads the page
 * (distribution.md §4.2). The server goes away while it restarts, so failed reads are waited through; the updater's
 * own failure is thrown with its words.
 */
export async function installServerUpdate(
  api: ApiClient,
  version: string,
  timeoutMs = 45 * 60_000,
): Promise<void> {
  await api.callTool("server.update", { version });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
    const status = await api.callTool("server.updateStatus", {}).catch(() => null);
    if (!status) continue;
    if (status.current === version) {
      window.location.reload();
      return;
    }
    if (status.progress?.state === "failed" && status.progress.version === version)
      throw new Error(status.progress.message ?? "The update failed.");
  }
  throw new Error("The update is taking longer than expected. Check Settings > Updates in a few minutes.");
}

function appUpdateKey(channel?: DesktopReleaseChannel) {
  return channel ? [...APP_UPDATE_KEY, channel] : APP_UPDATE_KEY;
}

/** Lets a check made by hand (Settings > Updates) update every badge at once. */
export function useSetAppUpdate(channel?: DesktopReleaseChannel) {
  const client = useQueryClient();
  return (found: FoundUpdate | null) => client.setQueryData(appUpdateKey(channel), found);
}

/** The shell's running version, for the dialog's "from" line and the chip's hover. */
function useShellVersion() {
  return useQuery({
    queryKey: ["shell-info"],
    queryFn: async () => (await shellInfo().catch(() => null)) ?? null,
    enabled: inDesktopShell(),
    staleTime: Number.POSITIVE_INFINITY,
  }).data?.version;
}

/** v1's splash dot: a corner badge on whatever leads to the update. */
export function UpdateDot({ className = "" }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={`pointer-events-none size-2.5 rounded-full bg-splash ring-2 ring-base-200 ${className}`}
    />
  );
}

/** "v1.4.2" for "1.4.2", leaving a version that already says "v" alone. */
export function versionLabel(version: string): string {
  return /^v\d/i.test(version) ? version : `v${version}`;
}

/**
 * The "Update available" card floating over the bottom left of the window (nothing at all when there is no update;
 * the frame keeps it out of flow, so it never takes room). It names the offered version, with the running one beside it, and Update opens the same dialog
 * as Settings > Updates. Dismissing hides it until the next load, or until a different version is offered.
 */
export function UpdateAvailableCard({
  className = "",
  dismissed: dismissedFrom,
  onDismiss,
}: {
  className?: string;
  /** The version dismissed, when the caller keeps it (UpdateNotices, to know whether the card is up). */
  dismissed?: string | null;
  onDismiss?: (version: string) => void;
}) {
  const { found, channel, desktopChannel, kind, current: serverCurrent } = useAppUpdate();
  const shellCurrent = useShellVersion();
  const current = kind === "server" ? serverCurrent : shellCurrent;
  const api = useApi();
  const [open, setOpen] = useState(false);
  const [dismissedHere, setDismissedHere] = useState<string | null>(null);
  const dismissed = dismissedFrom !== undefined ? dismissedFrom : dismissedHere;
  const setDismissed = onDismiss ?? setDismissedHere;
  if (!found || dismissed === found.version) return null;
  const version = versionLabel(found.version);
  return (
    <section aria-label="Update available" className={className}>
      <div className="flex min-w-0 items-center gap-3 rounded-lg bg-sheet py-2 pl-2 pr-1 max-sm:rounded-md text-ink shadow-float">
        <span
          aria-hidden="true"
          className="flex size-9 shrink-0 items-center justify-center rounded-md bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] text-splash-ink"
        >
          <ArrowUpCircleIcon className="size-5" />
        </span>
        <div className="min-w-0 grow">
          <p className="truncate text-ui font-semibold">Update available</p>
          <p className="truncate text-micro text-ink-muted">
            <span className="font-medium text-splash-ink">{version}</span>
            {current ? <span>{` · you're on ${versionLabel(current)}`}</span> : null}
          </p>
        </div>
        <Button variant="primary" size="sm" className="shrink-0" onClick={() => setOpen(true)}>
          Update
        </Button>
        <IconButton
          label="Dismiss update notice"
          title="Dismiss"
          className="shrink-0 coarse:size-11"
          onClick={() => setDismissed(found.version)}
        >
          <XMarkIcon aria-hidden="true" className="size-4" />
        </IconButton>
      </div>
      <UpdateDialog
        open={open}
        onOpenChange={setOpen}
        current={current ?? null}
        found={found}
        {...(channel ? { channel } : {})}
        kind={kind}
        onInstall={() =>
          kind === "server" ? installServerUpdate(api, found.version) : installUpdate(desktopChannel)
        }
      />
    </section>
  );
}
