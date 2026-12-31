import { useState } from "react";
import { useTool } from "../api/hooks";
import { Button } from "../design/button";
import { Outcome, Switch } from "../design/kit";
import { ManagedNote, managedBy, type Settings, useSave } from "../workspace/settings-common";
import { TELEMETRY_TIMING, TelemetryPreview, telemetryDestination } from "../workspace/TelemetryPreview";

/**
 * Setup's optional telemetry choice (config-and-air-gap.md section 5). It shows the organization's own setting, so
 * it starts off on a new one and keeps whatever was decided before; only using the switch changes it.
 */
export function TelemetryChoice() {
  const settings = useTool("settings.get", {});
  return settings.data ? <Choice settings={settings.data} /> : null;
}

function Choice({ settings }: { settings: Settings }) {
  const save = useSave();
  const [open, setOpen] = useState(false);
  const preview = useTool("settings.telemetryPreview", {});
  const { enabled, reason } = settings.telemetry;
  // Air-gapped mode or DO_NOT_TRACK: a reason while it is off means it can't be turned on to any effect.
  const blocked = !enabled && reason !== null;
  const locked = managedBy(settings, ["telemetry"]).length > 0;
  const linked = preview.data?.envelope.accountLinked === true;
  return (
    <section
      aria-labelledby="setup-telemetry"
      className="flex flex-col gap-3 rounded-lg border border-line bg-sheet p-4"
    >
      <h2 id="setup-telemetry" className="text-ui font-semibold text-ink">
        Product events (optional)
      </h2>
      <ManagedNote settings={settings} keys={["telemetry"]} />
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1 text-ui text-ink-muted">
          <p>
            {linked ? "Counts linked to your TurnPanel account" : "Anonymous counts"} that help improve
            TurnPanel: version and platform, rough sizes, the agents installed in this server's spaces, and
            when a space is created, a job starts or a setup page is finished. Never prompts, files, secrets,
            names or addresses.
          </p>
          <p>{TELEMETRY_TIMING}</p>
          {preview.data && preview.data.envelope.destination !== "turnpanel" ? (
            <p>{telemetryDestination(preview.data)}</p>
          ) : null}
          <p>
            {reason ?? "Off unless you turn it on. Change it any time in Settings, Privacy and security."}
          </p>
        </div>
        <Switch
          label="Send product events"
          checked={enabled}
          // Turning it on waits until it is known whether the counts would be linked; turning it off never waits.
          disabled={locked || blocked || save.isPending || (!enabled && !preview.data)}
          onCheckedChange={(next) => save.mutate({ telemetry: { enabled: next } })}
        />
      </div>
      <Button
        size="sm"
        variant="neutral"
        className="self-start"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {open ? "Hide what would be sent" : "See what would be sent"}
      </Button>
      {open && preview.data ? <TelemetryPreview preview={preview.data} /> : null}
      {/* Only when something went wrong: an empty status line would leave a gap under the button. */}
      {save.error || preview.error ? <Outcome error={save.error ?? preview.error} /> : null}
    </section>
  );
}
