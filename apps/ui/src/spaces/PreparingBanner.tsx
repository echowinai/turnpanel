import { useQueryClient } from "@tanstack/react-query";
import type { Space } from "@turnpanel/api";
import { useStreamTopic, useToolMutation } from "../api/hooks";
import { isAdminRole, useSession } from "../auth/session";
import { Button } from "../design/button";
import { Callout, Meter } from "../design/kit";
import { useSandboxDownload } from "../setup/ImageDownload";

/**
 * A space waiting for the environment it runs on (the base image) to download, so it can start by itself
 * (base-image.md section 5): "Preparing the space environment… 62%", or, when the download failed, what went wrong
 * and Retry. Never a step to take by hand in Settings.
 */
export function PreparingBanner({ space }: { space: Pick<Space, "id" | "waitingForImage"> }) {
  const waiting = space.waitingForImage === true;
  const client = useQueryClient();
  const me = useSession().data;
  const { download: d } = useSandboxDownload(waiting);
  // When the image lands the space starts: the space's own state is read again.
  useStreamTopic(waiting ? "workspace:image" : null, undefined, () => {
    void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
    void client.invalidateQueries({ queryKey: ["tool", "spaces.get"] });
  });
  const retry = useToolMutation("baseImage.download", {
    onSuccess: () => void client.invalidateQueries({ queryKey: ["tool", "machine.get"] }),
  });
  if (!waiting) return null;
  const admin = me ? isAdminRole(me.role) : false;
  if (d?.state === "failed")
    return (
      <div className="px-4 pt-4 sm:px-6">
        <Callout tone="warning" role="alert" title="The space environment didn't download">
          <span className="flex flex-col gap-2">
            <span>
              {d.error ?? "The download stopped."}{" "}
              {d.reason === "network" ? "" : "The space starts by itself once it is here."}
            </span>
            {admin ? (
              <Button
                size="sm"
                variant="tonal"
                className="self-start"
                disabled={retry.isPending}
                onClick={() => retry.mutate({})}
              >
                {retry.isPending ? "Retrying" : "Retry"}
              </Button>
            ) : (
              <span>TurnPanel tries again by itself.</span>
            )}
            {retry.error ? <span>{retry.error.message}</span> : null}
          </span>
        </Callout>
      </div>
    );
  const percent = d?.totalBytes ? Math.min(100, Math.floor((d.receivedBytes / d.totalBytes) * 100)) : null;
  return (
    <section aria-label="Preparing the space" className="flex flex-col gap-2 px-4 pt-4 sm:px-6">
      <p role="status" className="text-ui text-ink-muted">
        {d?.state === "verifying"
          ? "Preparing the space environment… checking the download"
          : `Preparing the space environment…${percent !== null ? ` ${percent}%` : ""}`}
        . The space starts by itself once it's ready.
      </p>
      <Meter
        label="Space environment download"
        warn={false}
        value={d?.receivedBytes ?? 0}
        max={d?.totalBytes ?? Math.max(d?.receivedBytes ?? 0, 1)}
      />
    </section>
  );
}
