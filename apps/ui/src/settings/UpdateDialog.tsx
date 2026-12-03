import { ArrowPathIcon, ExclamationTriangleIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { Dialog } from "radix-ui";
import { useState } from "react";
import { Button, floatLayer, IconButton } from "../design/button";

export interface FoundUpdate {
  version: string;
  notes: string | null;
}

type Phase = "available" | "installing";

/** Release notes arrive as plain text: lines that start with "-" or "*" are list items, the rest are paragraphs. */
function Notes({ notes, version }: { notes: string | null; version: string }) {
  const lines = (notes ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return <p className="text-ui leading-relaxed text-ink-muted">The release for {version} has no notes.</p>;
  }
  return (
    <div className="space-y-2">
      {lines.map((line, i) => {
        const item = /^[-*]\s+(.*)$/.exec(line);
        return item ? (
          <p key={i} className="flex gap-2 text-ui leading-relaxed text-ink">
            <span aria-hidden="true" className="mt-2 size-1.5 shrink-0 rounded-full bg-splash" />
            <span className="min-w-0">{item[1]}</span>
          </p>
        ) : (
          <p key={i} className="text-ui leading-relaxed text-ink">
            {line.replace(/^#+\s*/, "")}
          </p>
        );
      })}
    </div>
  );
}

/**
 * v1's update dialog: what is in the new version, then one decision. The desktop shell asks natively before it
 * downloads, installs and restarts (distribution.md section 4), so this dialog holds a fixed-height notes box and an
 * always-present progress track and swaps only the words between phases. The shell reports no download
 * percentage, so the track pulses while it works.
 */
export function UpdateDialog({
  open,
  onOpenChange,
  current,
  found,
  channel,
  onInstall,
  kind = "shell",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  current: string | null;
  found: FoundUpdate;
  channel?: string;
  onInstall: () => Promise<void>;
  /** `server`: the server downloads, installs and restarts itself (a browser on a Linux install). */
  kind?: "shell" | "server";
}) {
  const [phase, setPhase] = useState<Phase>("available");
  const [error, setError] = useState<string | null>(null);
  const installing = phase === "installing";

  const install = async () => {
    setPhase("installing");
    setError(null);
    try {
      // Resolves without restarting when the person says "Not now" in the shell's own prompt.
      await onInstall();
      setPhase("available");
    } catch (e) {
      setError(typeof e === "string" ? e : e instanceof Error ? e.message : "The update failed.");
      setPhase("available");
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !installing && onOpenChange(next)}>
      <Dialog.Portal>
        <Dialog.Overlay className="fade-in fixed inset-0 z-40 bg-scrim" />
        <Dialog.Content
          aria-describedby={undefined}
          className={`${floatLayer} pop-in fixed left-1/2 top-[12vh] z-50 flex max-h-[80vh] w-[min(35rem,calc(100vw-2rem))] -translate-x-1/2 flex-col rounded-lg max-sm:bottom-0 max-sm:left-0 max-sm:top-auto max-sm:w-full max-sm:translate-x-0 max-sm:rounded-b-none`}
        >
          <div className="flex items-start gap-3 px-6 pt-6">
            <div className="min-w-0 grow">
              <span className="inline-flex rounded-full bg-well px-2 py-0.5 text-micro font-medium text-ink-muted">
                {installing ? "Installing" : "Available"}
              </span>
              <Dialog.Title className="mt-2 font-display text-h3 font-semibold">
                {installing
                  ? `Installing TurnPanel ${found.version}`
                  : `TurnPanel ${found.version} is available`}
              </Dialog.Title>
              <p className="mt-1 max-w-[60ch] text-ui leading-relaxed text-ink-muted">
                {kind === "server"
                  ? installing
                    ? "The server downloads the new version, checks it, installs it and restarts. Spaces keep running. This page reloads once it is back."
                    : "Installing restarts the server once; spaces keep running. Database changes can't be undone, so make a backup first."
                  : installing
                    ? "TurnPanel closes, installs and reopens on the new version. This page reconnects once it is back."
                    : "Installing restarts TurnPanel once, and spaces restart with it. Database changes can't be undone, so make a backup first."}
              </p>
              <p className="mt-2 min-h-[17px] font-mono text-micro text-ink-muted">
                {current ? `Installed ${current}` : ""}
                {channel ? `${current ? ", " : ""}${channel} channel` : ""}
              </p>
            </div>
            <Dialog.Close asChild>
              <IconButton label="Close" className="-mr-2 -mt-2" disabled={installing}>
                <XMarkIcon className="size-5" />
              </IconButton>
            </Dialog.Close>
          </div>

          <h3 className="px-6 pt-4 text-micro font-semibold text-ink-subtle">
            What's new in {found.version}
          </h3>
          <div className="mx-6 mt-2 h-60 overflow-y-auto rounded-lg bg-well p-4">
            <Notes notes={found.notes} version={found.version} />
          </div>

          <div className="p-6">
            <div className="h-2 overflow-hidden rounded-full bg-wash" role="presentation">
              <div
                className={`h-full rounded-full bg-accent ${installing ? "w-1/3 motion-safe:animate-pulse" : "w-0"}`}
              />
            </div>
            <p className="mt-2 min-h-[18px] text-micro leading-[1.4]" role="status" aria-live="polite">
              {error ? (
                <span className="inline-flex items-center gap-2 text-error-ink">
                  <ExclamationTriangleIcon aria-hidden="true" className="size-4 shrink-0" />
                  {error}
                </span>
              ) : installing ? (
                <span className="text-ink-muted">
                  {kind === "server"
                    ? "Installing. This takes a few minutes."
                    : "Confirm in the prompt, then it downloads and restarts."}
                </span>
              ) : null}
            </p>
            <div className="mt-3 flex flex-wrap justify-end gap-2">
              <Button variant="ghost" disabled={installing} onClick={() => onOpenChange(false)}>
                Later
              </Button>
              <Button
                variant="primary"
                disabled={installing}
                aria-busy={installing}
                onClick={() => void install()}
              >
                {installing ? (
                  <ArrowPathIcon aria-hidden="true" className="size-4 motion-safe:animate-spin" />
                ) : null}
                Restart and install
              </Button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
