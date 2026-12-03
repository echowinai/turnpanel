import { CheckCircleIcon, ExclamationCircleIcon } from "@heroicons/react/24/outline";
import { type UploadProgress, uploadProgressText } from "@turnpanel/api";
import { Button } from "../design/button";

/** One file being added to a folder, with where it stands. */
export interface Transfer {
  id: number;
  name: string;
  dir: string;
  state: "waiting" | "uploading" | "done" | "error";
  /** Why it failed, in words. */
  message?: string;
  progress?: UploadProgress;
  cancel?: () => void;
}

const STATUS = { waiting: "Waiting", uploading: "Uploading", done: "Added", error: "" } as const;

/** Every file of the uploads in this visit: its status and, when it failed, why. Cleared once none is running. */
export function UploadStatus({ transfers, onClear }: { transfers: Transfer[]; onClear: () => void }) {
  if (transfers.length === 0) return null;
  const active = transfers.filter((t) => t.state === "waiting" || t.state === "uploading").length;
  const failed = transfers.filter((t) => t.state === "error").length;
  const summary = active
    ? `Uploading ${transfers.length - active} of ${transfers.length}`
    : failed
      ? `${failed} of ${transfers.length} could not be added`
      : `${transfers.length} ${transfers.length === 1 ? "file" : "files"} added`;
  return (
    <section aria-label="Uploads" className="flex flex-col gap-2 rounded-md bg-well p-3 text-ui">
      <div className="flex items-center justify-between gap-2">
        <p role="status" aria-busy={active > 0} className="font-medium">
          {summary}
        </p>
        {active ? null : (
          <Button size="sm" variant="ghost" onClick={onClear}>
            Clear
          </Button>
        )}
      </div>
      <ul className="flex flex-col gap-1">
        {transfers.map((t) => (
          <li key={t.id} className="flex items-start gap-2">
            {t.state === "error" ? (
              <ExclamationCircleIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-error-ink" />
            ) : t.state === "done" ? (
              <CheckCircleIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-ink-subtle" />
            ) : (
              <span aria-hidden="true" className="mt-1.5 size-2.5 shrink-0 rounded-full bg-splash/60" />
            )}
            <span className="min-w-0 flex-1 break-words">
              <span className="font-mono">{t.name}</span>
              {t.state === "error" ? (
                <span className="block text-micro text-error-ink">{t.message}</span>
              ) : (
                <span className="ml-2 text-micro text-ink-subtle">
                  {t.progress && t.state === "uploading" ? uploadProgressText(t.progress) : STATUS[t.state]}
                </span>
              )}
            </span>
            {t.state === "uploading" && (
              <Button size="sm" variant="ghost" onClick={t.cancel}>
                Cancel
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
