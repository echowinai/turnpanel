import { useQueryClient } from "@tanstack/react-query";
import { useStreamTopic, useTool, useToolMutation } from "../api/hooks";
import { Button } from "../design/button";
import { formatBytes } from "../design/format";
import { Meter } from "../design/kit";

/**
 * The base image a Personal install downloads by itself (base-image.md section 5), as onboarding sees it: whether
 * sandboxes still wait for it, and the download's progress, kept current from `workspace:image`.
 */
export function useSandboxDownload(enabled = true) {
  const client = useQueryClient();
  const machine = useTool("machine.get", {}, { enabled });
  // Each event re-reads the machine, so the figures shown are the server's own.
  useStreamTopic(enabled ? "workspace:image" : null, undefined, () =>
    client.invalidateQueries({ queryKey: ["tool", "machine.get"] }),
  );
  const m = machine.data;
  const d = m?.baseImage.download;
  // Only a machine that boots sandboxes and can download the image waits for it.
  const sandboxed = m?.vms.available || m?.containers?.available;
  const waiting = Boolean(
    sandboxed && m && !m.containerNode && !m.baseImage.current && !m.baseImage.downloadUnavailable,
  );
  return { machine: m, download: d, waiting };
}

/** A quiet card under the page while the sandbox download runs, with a way to start it again if it stopped. */
export function SandboxDownload() {
  const { download: d, waiting } = useSandboxDownload();
  const client = useQueryClient();
  const retry = useToolMutation("baseImage.download", {
    onSuccess: () => void client.invalidateQueries({ queryKey: ["tool", "machine.get"] }),
  });
  if (!waiting || !d) return null;
  const failed = d.state === "failed";
  return (
    <section
      aria-label="Sandbox download"
      className="flex flex-col gap-2 rounded-md border border-line bg-well p-3 text-ui"
    >
      <div className="flex items-baseline justify-between gap-3">
        <span className="font-medium text-ink">
          {failed ? "The sandbox download stopped" : "Getting sandboxes ready"}
        </span>
        {!failed && d.totalBytes ? (
          <span className="font-mono text-micro text-ink-subtle tabular-nums">
            {Math.floor((d.receivedBytes / d.totalBytes) * 100)}%
          </span>
        ) : null}
      </div>
      {failed ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="alert" className="text-ink-muted">
            {d.error ?? "It didn't finish."} TurnPanel tries again by itself.
          </p>
          <Button size="sm" variant="tonal" disabled={retry.isPending} onClick={() => retry.mutate({})}>
            Try now
          </Button>
        </div>
      ) : (
        <>
          <Meter
            label="Sandbox download"
            warn={false}
            value={d.receivedBytes}
            max={d.totalBytes ?? Math.max(d.receivedBytes, 1)}
          />
          <p role="status" className="text-micro text-ink-muted">
            {d.state === "verifying"
              ? "Checking the download is genuine."
              : d.state === "downloading"
                ? `${formatBytes(d.receivedBytes)}${d.totalBytes ? ` of ${formatBytes(d.totalBytes)}` : ""}. Carry on while it downloads.`
                : "Starting the download."}
          </p>
        </>
      )}
    </section>
  );
}
