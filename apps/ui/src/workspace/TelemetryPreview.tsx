import type { ToolOutput } from "../api/tools";

export type TelemetryPreviewData = ToolOutput<"settings.telemetryPreview">;

/** When things go (TELEMETRY.md), said wherever telemetry can be turned on, so a quiet first day is expected. */
export const TELEMETRY_TIMING =
  "Organization details are sent when the server starts and once a day after that, so the first ones can take up to a day after you turn this on. Events such as a new space go within about five minutes.";

const DESTINATION = {
  turnpanel: "Sent to TurnPanel through its add-on.",
  collector: "Sent to the collector this server is configured with, not to TurnPanel.",
  none: "This build has no TurnPanel add-on, so nothing is sent.",
} as const;

export const telemetryDestination = (preview: TelemetryPreviewData) =>
  DESTINATION[preview.envelope.destination];

/** Everything a batch can hold (settings.telemetryPreview). Looking at it sends nothing. */
export function TelemetryPreview({ preview }: { preview: TelemetryPreviewData }) {
  const { build, accountLinked } = preview.envelope;
  return (
    <div className="flex flex-col gap-3 rounded-md bg-well p-4 text-ui text-ink-muted">
      <section className="flex flex-col gap-1">
        <h4 className="font-semibold text-ink">Organization details, as they are now</h4>
        <ul className="flex flex-col gap-1 font-mono text-micro">
          {preview.events.map((e) => (
            <li key={e.name} className="break-all">
              {e.name} {JSON.stringify(e.properties)}
            </li>
          ))}
        </ul>
        <p>
          Installed agents are those in spaces this server runs itself. Spaces on other nodes aren't looked
          at.
        </p>
      </section>
      <section className="flex flex-col gap-1">
        <h4 className="font-semibold text-ink">Events when something happens</h4>
        <ul className="flex flex-col gap-1">
          {preview.onAction.map((e) => (
            <li key={e.name} className="[overflow-wrap:anywhere]">
              <span className="font-mono text-micro">{e.name}</span>: {e.when.toLowerCase()}
              {Object.entries(e.properties).length > 0
                ? `, with ${Object.entries(e.properties)
                    .map(([key, value]) => `${key} (${value})`)
                    .join(" and ")}`
                : ", with no details"}
              .
            </li>
          ))}
        </ul>
      </section>
      <section className="flex flex-col gap-1">
        <h4 className="font-semibold text-ink">With every batch</h4>
        <p className="[overflow-wrap:anywhere]">
          A random id made once for this installation, the time of each event, and the build:{" "}
          <span className="font-mono text-micro">{JSON.stringify(build)}</span>.{" "}
          {accountLinked
            ? "Batches are linked to your TurnPanel account, because this server is configured to."
            : "Batches are not linked to an account."}
        </p>
        <p>{telemetryDestination(preview)}</p>
      </section>
      {/* Only each item's first letter, so "URLs" stays as it is written. */}
      <p>Never sent: {preview.neverSent.map((s) => s.charAt(0).toLowerCase() + s.slice(1)).join("; ")}.</p>
    </div>
  );
}
