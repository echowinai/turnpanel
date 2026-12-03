import { TruckIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { useApi } from "../api/hooks";
import { isAdminRole, useSession } from "../auth/session";
import { IconButton } from "../design/button";

import { setupMoveCall, useMoveTool } from "./api";
import { activeMove, whenWords } from "./format";
import { SETUP_MOVE_PATH, type SetupMoveStatus } from "./types";

const SOON_MS = 30 * 60_000;
const MOVED_BANNER_MS = 7 * 24 * 3600_000;
const DISMISSED = "turnpanel.movedNotice.dismissed";

/**
 * A scheduled switch on this machine, within 30 minutes (migration.md section 6): the time it happens. Read from
 * `move.list`, which organization admins may call.
 * TODO(WP1): the spec shows this banner to everyone signed in; members can't read `move.list`, so they need the
 * time from somewhere they can read (the session or a stream event). Until then admins see it.
 */
export function useSwitchSoon(now: number = Date.now()) {
  const me = useSession().data;
  const admin = me ? isAdminRole(me.role) : false;
  const list = useMoveTool("move.list", {}, { enabled: admin, refetchInterval: 60_000 });
  const m = activeMove(list.data?.moves ?? []);
  if (m?.state !== "ready_to_switch" || !m.switchAt) return null;
  const at = Date.parse(m.switchAt);
  return at > now && at - now <= SOON_MS ? m.switchAt : null;
}

/** Moved here from another machine within 7 days, and this browser hasn't dismissed it (section 11.3). Admins. */
export function useMovedFrom(now: number = Date.now()) {
  const api = useApi();
  const me = useSession().data;
  const admin = me ? isAdminRole(me.role) : false;
  const status = useQuery({
    queryKey: ["setup-move"],
    queryFn: () => setupMoveCall<SetupMoveStatus>(api, SETUP_MOVE_PATH),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    enabled: admin,
  });
  const [dismissed, setDismissed] = useState(() => {
    try {
      return window.localStorage.getItem(DISMISSED);
    } catch {
      return null;
    }
  });
  const from =
    status.data?.state === "switched" || status.data?.state === "finished"
      ? status.data.movedFrom
      : undefined;
  const fresh = from && now - Date.parse(from.at) < MOVED_BANNER_MS && from.moveId !== dismissed;
  return {
    from: fresh ? from : undefined,
    dismiss: () => {
      if (!from) return;
      setDismissed(from.moveId);
      try {
        window.localStorage.setItem(DISMISSED, from.moveId);
      } catch {
        // Storage is blocked: dismissed until the page loads again.
      }
    },
  };
}

function Notice({
  label,
  children,
  onDismiss,
}: {
  label: string;
  children: React.ReactNode;
  onDismiss?: () => void;
}) {
  return (
    <section aria-label={label}>
      <div className="flex min-w-0 items-center gap-3 rounded-lg bg-sheet py-2 pl-2 pr-1 text-ink shadow-float max-sm:rounded-md">
        <span
          aria-hidden="true"
          className="flex size-9 shrink-0 items-center justify-center rounded-md bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] text-splash-ink"
        >
          <TruckIcon className="size-5" />
        </span>
        <div className="flex min-w-0 grow flex-col gap-1">{children}</div>
        {onDismiss ? (
          <IconButton label="Dismiss" title="Dismiss" className="shrink-0 coarse:size-11" onClick={onDismiss}>
            <XMarkIcon aria-hidden="true" className="size-4" />
          </IconButton>
        ) : null}
      </div>
    </section>
  );
}

/** "This organization moves to another machine at 14:00. It will be unavailable for a few minutes." */
export function SwitchSoonNotice({ at }: { at: string }) {
  return (
    <Notice label="Moving to another machine">
      <p className="text-ui text-ink">
        This organization moves to another machine on {whenWords(at)}. It will be unavailable for a few
        minutes.
      </p>
    </Notice>
  );
}

/** "Moved from <source> on <date>. Check the settings that belong to a machine: <list>." */
export function MovedFromNotice({
  from,
  onDismiss,
}: {
  /** `settings`: the machine settings to check, when the server lists them. */
  from: { source: string; at: string; settings?: string[] };
  onDismiss: () => void;
}) {
  return (
    <Notice label="Moved from another machine" onDismiss={onDismiss}>
      <p className="text-ui text-ink">
        Moved from <span className="font-mono">{from.source}</span> on {whenWords(from.at)}.
        {from.settings?.length
          ? ` Check the settings that belong to a machine: ${from.settings.join(", ")}.`
          : " Check the settings that belong to a machine, such as HTTPS, in Settings."}
      </p>
      <Link
        to="/settings/organization"
        className="self-start text-micro text-ink-muted underline underline-offset-2"
      >
        Open Settings
      </Link>
    </Notice>
  );
}
