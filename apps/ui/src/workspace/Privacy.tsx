import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTool, useToolMutation } from "../api/hooks";
import { Button, field } from "../design/button";
import {
  Check,
  ConfirmDialog,
  Group,
  Labeled,
  Loaded,
  Outcome,
  SettingRow,
  SettingsList,
  SettingsSkeleton,
  Switch,
} from "../design/kit";
import { lines, ManagedNote, managedBy, type Settings, useSave, WithSettings } from "./settings-common";

function AirGapGroup({ settings }: { settings: Settings }) {
  const client = useQueryClient();
  const save = useSave();
  const toggle = useToolMutation("settings.airGap", {
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["tool", "settings.get"] });
      setFirst(false);
      setSecond(false);
      setTyped(false);
    },
  });
  const on = settings.airGap;
  const locked = managedBy(settings, ["air_gap"]).length > 0;
  const [first, setFirst] = useState(false);
  const [second, setSecond] = useState(false);
  const [typed, setTyped] = useState(false);
  const [allow, setAllow] = useState(settings.internalAllow.join("\n"));
  const [addresses, setAddresses] = useState(settings.allowedAddresses.join("\n"));
  const listsLocked = managedBy(settings, ["internal_allow", "allowed_addresses"]).length > 0;
  return (
    <Group title="Air-gapped mode">
      <ManagedNote settings={settings} keys={["air_gap"]} />
      <SettingsList label="Air-gapped mode">
        <SettingRow
          label="Air-gapped mode"
          hint="Stops model providers, web search, the tunnel, the account, the TurnPanel add-on and update checks. Nothing leaves this machine."
        >
          <Switch
            label="Air-gapped mode"
            checked={on}
            disabled={locked || toggle.isPending}
            onCheckedChange={() => setFirst(true)}
          />
        </SettingRow>
      </SettingsList>
      <Outcome error={toggle.error} />
      <ConfirmDialog
        open={first}
        onOpenChange={setFirst}
        title={on ? "Leave air-gapped mode?" : "Turn on air-gapped mode?"}
        confirmLabel="Continue"
        onConfirm={() => {
          setFirst(false);
          setSecond(true);
        }}
      >
        {on ? (
          <p>
            This organization will be able to make outside calls again: update checks, the account connection,
            model providers and web search.
          </p>
        ) : (
          <p>
            Hosted models, online providers, web search, the tunnel, the account connection and update checks
            all stop at once, and every space is limited to this organization and the hosts you allow below.
            Jobs using online models will need an inference endpoint reachable without the internet.
          </p>
        )}
      </ConfirmDialog>
      <ConfirmDialog
        open={second}
        onOpenChange={(o) => {
          setSecond(o);
          if (!o) setTyped(false);
        }}
        title={on ? "Confirm leaving air-gapped mode" : "Confirm air-gapped mode"}
        confirmLabel={on ? "Leave air-gapped mode" : "Turn it on"}
        danger={!on}
        pending={toggle.isPending}
        error={toggle.error}
        onConfirm={() => {
          if (!typed) return;
          toggle.mutate({ enabled: !on, confirm: true });
        }}
      >
        <p>
          This is the second confirmation.{" "}
          {on
            ? "Turning it on again is allowed at any time."
            : "Turning it back off is allowed at any time, but nothing already blocked is replayed."}
        </p>
        <Check
          label={
            on ? "I understand outside calls will start again" : "I understand which outside calls will stop"
          }
          checked={typed}
          onCheckedChange={setTyped}
        />
        {!typed ? <p className="text-micro text-ink-subtle">Tick the box to enable the button.</p> : null}
      </ConfirmDialog>

      <ManagedNote settings={settings} keys={["internal_allow", "allowed_addresses"]} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Labeled
          label="Hosts spaces may reach in air-gapped mode"
          hint="One per line: a company Git server, a package mirror."
        >
          <textarea
            className={`${field} min-h-24`}
            value={allow}
            onChange={(e) => setAllow(e.target.value)}
            disabled={listsLocked}
          />
        </Labeled>
        <Labeled
          label="Private addresses spaces may reach"
          hint="One per line: an address or a range such as 10.0.0.0/24."
        >
          <textarea
            className={`${field} min-h-24`}
            value={addresses}
            onChange={(e) => setAddresses(e.target.value)}
            disabled={listsLocked}
          />
        </Labeled>
      </div>
      {!listsLocked ? (
        <Button
          variant="neutral"
          className="self-start"
          disabled={save.isPending}
          onClick={() => save.mutate({ internalAllow: lines(allow), allowedAddresses: lines(addresses) })}
        >
          Save the allow lists
        </Button>
      ) : null}
      <Outcome error={save.error} done={save.isSuccess ? "Saved." : undefined} />
    </Group>
  );
}

function TelemetryGroup({ settings }: { settings: Settings }) {
  const save = useSave();
  const [open, setOpen] = useState(false);
  const preview = useTool("settings.telemetryPreview", {}, { enabled: open });
  const locked = managedBy(settings, ["telemetry"]).length > 0;
  const t = settings.telemetry;
  return (
    <Group title="Telemetry">
      <ManagedNote settings={settings} keys={["telemetry"]} />
      <SettingsList label="Telemetry">
        <SettingRow
          label="Send anonymous product events"
          hint={t.reason ?? "Off by default. Never content: no prompts, files, secrets, names or addresses."}
        >
          <Switch
            label="Send anonymous product events"
            checked={t.enabled}
            disabled={locked || save.isPending}
            onCheckedChange={(enabled) => save.mutate({ telemetry: { enabled } })}
          />
        </SettingRow>
        <SettingRow
          label="What would be sent"
          hint={t.enabled && !t.reason && !t.sending ? "Nothing is sent from this build." : undefined}
        >
          <Button size="sm" variant="neutral" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {open ? "Hide what would be sent" : "See what would be sent"}
          </Button>
        </SettingRow>
      </SettingsList>
      {open ? (
        <Loaded
          query={preview}
          label="Loading the preview"
          skeleton={<SettingsSkeleton label="Loading the preview" rows={1} />}
        >
          {(p) => (
            <div className="flex flex-col gap-2 rounded-md bg-well p-4">
              <ul className="flex flex-col gap-1 font-mono text-micro">
                {p.events.map((e) => (
                  <li key={e.name} className="break-all">
                    {e.name} {JSON.stringify(e.properties)}
                  </li>
                ))}
              </ul>
              <p className="text-ui text-ink-muted">Never sent: {p.neverSent.join("; ").toLowerCase()}.</p>
            </div>
          )}
        </Loaded>
      ) : null}
      <Outcome error={save.error} />
    </Group>
  );
}

/** Settings > Privacy and security. */
export function PrivacySection() {
  return (
    <WithSettings label="privacy settings">
      {(s) => (
        <>
          <AirGapGroup settings={s} />
          <TelemetryGroup settings={s} />
        </>
      )}
    </WithSettings>
  );
}
