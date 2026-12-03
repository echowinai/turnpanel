import { ArchiveBoxArrowDownIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useApi } from "../api/hooks";
import { isAdminRole, useSession } from "../auth/session";
import { Button, IconButton } from "../design/button";
import { setupRestoreCall, useBackupsMutation } from "./api";
import { restoredWords } from "./format";
import { SETUP_RESTORE_PATH, type SetupRestoreStatus } from "./types";

const KEY = "turnpanel.restoredNotice.dismissed";

const dismissedFor = (): string | null => {
  try {
    return window.localStorage.getItem(KEY);
  } catch {
    return null;
  }
};

/** Whether the organization was restored from a backup and this browser hasn't dismissed the notice yet. */
export function useRestoredNotice() {
  const api = useApi();
  const status = useQuery({
    queryKey: ["setup-restore"],
    queryFn: () => setupRestoreCall<SetupRestoreStatus>(api, SETUP_RESTORE_PATH),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const [dismissed, setDismissed] = useState(dismissedFor);
  const at = status.data?.state === "done" ? status.data.restoredFrom : null;
  return {
    at: at && at !== dismissed ? at : null,
    dismiss: () => {
      if (!at) return;
      setDismissed(at);
      try {
        window.localStorage.setItem(KEY, at);
      } catch {
        // Storage is blocked: it is dismissed until the page loads again.
      }
    },
  };
}

/**
 * After a restore onto a new machine (section 7.4): "Restored from the backup of <date>. Start jobs and automations
 * when you're ready." Every space's jobs and automations are paused until someone starts them, so this says why,
 * and for organization admins offers to start them all (`backups.restore.resume` with no space), which dismisses it.
 */
export function RestoredNotice({ at, onDismiss }: { at: string; onDismiss: () => void }) {
  const me = useSession().data;
  const admin = me ? isAdminRole(me.role) : false;
  const resume = useBackupsMutation("backups.restore.resume", { onSuccess: onDismiss });
  return (
    <section aria-label="Restored from a backup">
      <div className="flex min-w-0 items-center gap-3 rounded-lg bg-sheet py-2 pl-2 pr-1 text-ink shadow-float max-sm:rounded-md">
        <span
          aria-hidden="true"
          className="flex size-9 shrink-0 items-center justify-center rounded-md bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] text-splash-ink"
        >
          <ArchiveBoxArrowDownIcon className="size-5" />
        </span>
        <div className="flex min-w-0 grow flex-col gap-1">
          <p className="text-ui text-ink">{restoredWords(at)}</p>
          {resume.isError ? (
            <p role="alert" className="text-micro text-error-ink">
              {resume.error.message}
            </p>
          ) : null}
          {admin ? (
            <Button
              size="sm"
              variant="tonal"
              className="self-start"
              disabled={resume.isPending}
              onClick={() => resume.mutate({})}
            >
              {resume.isPending ? "Starting" : "Start jobs and automations"}
            </Button>
          ) : null}
        </div>
        <IconButton label="Dismiss" title="Dismiss" className="shrink-0 coarse:size-11" onClick={onDismiss}>
          <XMarkIcon aria-hidden="true" className="size-4" />
        </IconButton>
      </div>
    </section>
  );
}
