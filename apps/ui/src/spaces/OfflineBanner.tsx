import type { Space } from "@turnpanel/api";
import { useRailMarkers } from "../api/hooks";
import { formatWhen } from "../design/format";
import { Callout } from "../design/kit";
import { StatusDot } from "../design/status-dot";

/**
 * What a space says when it can't do its work (screens.md §1, §2). A stopped space says nothing here: the
 * panel's header already says "stopped", and starting a job starts it. Trouble that needs a person is a callout;
 * a change in progress is one quiet line. Both sit above the page in a reserved row.
 */
export function OfflineBanner({ space }: { space: Space }) {
  const markers = useRailMarkers();
  const since = markers[space.id]?.offlineSince;
  const node = space.kind === "super" ? "the host" : space.homeNodeName;
  switch (space.status) {
    case "unavailable":
      return (
        <div className="px-4 pt-4 sm:px-6">
          <Callout
            tone="warning"
            role="status"
            title={`Offline${since ? ` since ${formatWhen(since)}` : ""}`}
          >
            {node} can't be reached. What was already loaded stays readable, and the space picks up when{" "}
            {node} is back.
          </Callout>
        </div>
      );
    case "crashed":
      return (
        <div className="px-4 pt-4 sm:px-6">
          <Callout tone="warning" role="status" title="Stopped unexpectedly">
            Running jobs were interrupted. Restart the space from Settings, Runtime.
          </Callout>
        </div>
      );
    case "starting":
    case "restarting":
    case "stopping":
      return (
        <p role="status" className="flex items-center gap-2 px-4 pt-4 text-ui text-ink-muted sm:px-6">
          <StatusDot look="running" small />
          {space.status === "starting"
            ? "Starting. Jobs wait until the space is ready."
            : space.status === "stopping"
              ? "Stopping."
              : "Restarting to apply changes. Jobs wait until the space is ready."}
        </p>
      );
    case "stopped":
    case "running":
      return null;
  }
}
