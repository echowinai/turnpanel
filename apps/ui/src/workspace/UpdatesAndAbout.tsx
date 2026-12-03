import { useState } from "react";
import { useCan } from "../api/capabilities";
import { Button, field } from "../design/button";
import { Group, Outcome, Select, SettingRow, SettingsList, Switch } from "../design/kit";
import { AboutGroup, UpdatesGroup as VersionGroup } from "../settings/UpdatesAbout";
import { BaseImageUpdates } from "./BaseImageUpdates";
import { ManagedNote, managedBy, type Settings, useSave, WithSettings } from "./settings-common";

const CHANNELS = [
  { value: "stable", label: "Stable" },
  { value: "beta", label: "Beta" },
  { value: "nightly", label: "Nightly" },
] as const;

function UpdatesGroup({ settings }: { settings: Settings }) {
  const save = useSave();
  const u = settings.updates;
  const keys = [
    "update_checks",
    "update_policy",
    "update_window_start",
    "update_window_hours",
    "release_channel",
  ];
  const locked = managedBy(settings, keys).length > 0;
  const [policy, setPolicy] = useState(u.policy);
  const [channel, setChannel] = useState(u.channel);
  const [checks, setChecks] = useState(u.checks);
  const [start, setStart] = useState(String(u.window.startHour));
  const [hours, setHours] = useState(String(u.window.hours));
  if (settings.variant === "personal") {
    const personalKeys = ["update_checks", "release_channel"];
    const checksLocked = managedBy(settings, ["update_checks"]).length > 0;
    const channelLocked = managedBy(settings, ["release_channel"]).length > 0;
    return (
      <Group title="Personal updates">
        <ManagedNote settings={settings} keys={personalKeys} />
        <p className="text-ui text-ink-muted">
          Beta offers tested nightly builds. The desktop app asks before installing an update.
        </p>
        <form
          className="flex flex-col gap-3"
          onSubmit={(ev) => {
            ev.preventDefault();
            save.mutate({
              updates: {
                ...(!checksLocked && checks !== u.checks ? { checks } : {}),
                ...(!channelLocked && channel !== u.channel ? { channel } : {}),
              },
            });
          }}
        >
          <SettingsList label="Personal updates">
            <SettingRow label="Check for updates">
              <Switch
                label="Check for updates"
                checked={checks}
                disabled={checksLocked || save.isPending}
                onCheckedChange={setChecks}
              />
            </SettingRow>
            <SettingRow label="Release channel">
              <Select
                label="Release channel"
                value={channel}
                onValueChange={setChannel}
                disabled={channelLocked || save.isPending}
                options={CHANNELS}
              />
            </SettingRow>
          </SettingsList>
          {!checksLocked || !channelLocked ? (
            <Button
              type="submit"
              variant="tonal"
              className="self-start"
              disabled={
                save.isPending ||
                ((checksLocked || checks === u.checks) && (channelLocked || channel === u.channel))
              }
            >
              {save.isPending ? "Saving" : "Save update settings"}
            </Button>
          ) : null}
        </form>
        <Outcome error={save.error} done={save.isSuccess ? "Saved." : undefined} />
      </Group>
    );
  }
  return (
    <Group title="Release channel">
      <ManagedNote settings={settings} keys={keys} />
      <form
        className="flex flex-col gap-3"
        onSubmit={(ev) => {
          ev.preventDefault();
          save.mutate({
            updates: {
              checks,
              channel,
              policy,
              window: { startHour: Number(start) || 0, hours: Number(hours) || 1 },
            },
          });
        }}
      >
        <SettingsList label="Release channel">
          <SettingRow label="Check for updates">
            <Switch
              label="Check for updates"
              checked={checks}
              disabled={locked}
              onCheckedChange={setChecks}
            />
          </SettingRow>
          <SettingRow label="When an update is out">
            <div className="w-64 shrink-0">
              <Select
                label="When an update is out"
                value={policy}
                onValueChange={setPolicy}
                disabled={locked}
                options={[
                  { value: "manual", label: "Do nothing", hint: "I'll update myself" },
                  { value: "notify", label: "Tell the admins" },
                  { value: "window", label: "Apply it", hint: "In the maintenance window" },
                ]}
              />
            </div>
          </SettingRow>
          <SettingRow label="Release channel">
            <div className="w-64 shrink-0">
              <Select
                label="Release channel"
                value={channel}
                onValueChange={setChannel}
                disabled={locked}
                options={CHANNELS}
              />
            </div>
          </SettingRow>
          {policy === "window" ? (
            <SettingRow
              label="Maintenance window"
              hint="Start hour from 0 to 23, then how many hours it lasts."
            >
              <input
                aria-label="Window starts at (hour)"
                className={`${field} !w-20 font-mono`}
                inputMode="numeric"
                value={start}
                onChange={(e) => setStart(e.target.value)}
                disabled={locked}
              />
              <span className="text-ui text-ink-muted">for</span>
              <input
                aria-label="Window lasts (hours)"
                className={`${field} !w-20 font-mono`}
                inputMode="numeric"
                value={hours}
                onChange={(e) => setHours(e.target.value)}
                disabled={locked}
              />
              <span className="text-ui text-ink-muted">hours</span>
            </SettingRow>
          ) : null}
        </SettingsList>
        {!locked ? (
          <Button type="submit" variant="tonal" className="self-start" disabled={save.isPending}>
            {save.isPending ? "Saving" : "Save update settings"}
          </Button>
        ) : null}
      </form>
      <Outcome error={save.error} done={save.isSuccess ? "Saved." : undefined} />
    </Group>
  );
}

/** Settings > Updates. The policy is for admins; the version and notices are for everyone. */
export function UpdatesAndAboutSection() {
  const can = useCan();
  return (
    <>
      {can("settings.get") ? (
        <WithSettings label="update settings">{(s) => <UpdatesGroup settings={s} />}</WithSettings>
      ) : null}
      {can("machine.get") ? <BaseImageUpdates /> : null}
      <VersionGroup />
      <AboutGroup />
    </>
  );
}
