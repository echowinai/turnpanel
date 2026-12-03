import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toolKey, useApi, useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { Button, field } from "../design/button";
import {
  Callout,
  EmptyState,
  Group,
  ListRow,
  Loaded,
  Outcome,
  Page,
  Sections,
  SettingRow,
  SettingsList,
  SettingsSkeleton,
  Switch,
} from "../design/kit";
import { Time } from "../design/time";
import { inDesktopShell } from "../shell/desktop";
import { KindRules, PriorityDefaults } from "./NotificationRules";
import { pushSupported, subscribeToPush } from "./webpush";

function Preferences() {
  const client = useQueryClient();
  const prefs = useTool("notifications.preferences.get", {});
  const set = useToolMutation("notifications.preferences.set", {
    onSuccess: (data) => client.setQueryData(toolKey("notifications.preferences.get", null, {}), data),
  });
  const [start, setStart] = useState<string | null>(null);
  const [end, setEnd] = useState<string | null>(null);
  return (
    <Loaded
      query={prefs}
      label="Loading preferences"
      skeleton={<SettingsSkeleton label="Loading preferences" rows={9} />}
    >
      {(p) => (
        <>
          <PriorityDefaults prefs={p} set={set} />
          <KindRules prefs={p} set={set} />
          <Group
            title="Pop-ups"
            note="Shows in the corner when a job of yours needs you while you are elsewhere in TurnPanel."
          >
            <SettingsList label="Pop-ups">
              <SettingRow label="Pop up when a job needs you">
                <Switch
                  label="Pop up when a job needs you"
                  checked={p.popups}
                  disabled={set.isPending}
                  onCheckedChange={(v) => set.mutate({ popups: v })}
                />
              </SettingRow>
            </SettingsList>
          </Group>
          <Group title="Quiet hours" note="Push and email wait until they end. Security stays on.">
            <SettingsList label="Quiet hours">
              <SettingRow label="Quiet hours">
                <input
                  type="time"
                  aria-label="Quiet hours from"
                  className={`${field} !w-28 font-mono`}
                  value={start ?? p.quietHours?.start ?? ""}
                  onChange={(e) => setStart(e.target.value)}
                />
                <span className="text-ui text-ink-muted">to</span>
                <input
                  type="time"
                  aria-label="Quiet hours until"
                  className={`${field} !w-28 font-mono`}
                  value={end ?? p.quietHours?.end ?? ""}
                  onChange={(e) => setEnd(e.target.value)}
                />
                <Button
                  size="sm"
                  variant="neutral"
                  disabled={set.isPending || !(start ?? p.quietHours?.start) || !(end ?? p.quietHours?.end)}
                  onClick={() =>
                    set.mutate({
                      quietHours: {
                        start: (start ?? p.quietHours?.start) as string,
                        end: (end ?? p.quietHours?.end) as string,
                        timeZone: p.quietHours?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
                      },
                    })
                  }
                >
                  Save
                </Button>
                {p.quietHours ? (
                  <Button size="sm" variant="ghost" onClick={() => set.mutate({ quietHours: null })}>
                    Clear
                  </Button>
                ) : null}
              </SettingRow>
            </SettingsList>
          </Group>
        </>
      )}
    </Loaded>
  );
}

type Devices = ToolOutput<"push.list">;

function Devices() {
  const api = useApi();
  const client = useQueryClient();
  const devices = useTool("push.list", {});
  const refresh = () => void client.invalidateQueries({ queryKey: toolKey("push.list", null) });
  const unsubscribe = useToolMutation("push.unsubscribe", { onSuccess: refresh });
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const desktop = inDesktopShell();

  const enable = async () => {
    setBusy(true);
    setError(null);
    try {
      const { key } = await api.callTool("push.publicKey", {});
      const reg = await subscribeToPush(key);
      await api.callTool("push.subscribe", { ...reg, deviceLabel: navigator.platform || "This browser" });
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e : new Error("Push notifications couldn't be turned on."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Group title="Push on your devices" note="Push shows a short title and body, never job content.">
      {desktop ? (
        <Callout tone="info">
          The desktop app uses the system's own notification center, so there is nothing to turn on here.
        </Callout>
      ) : pushSupported() ? (
        <Button
          size="sm"
          variant="neutral"
          className="self-start"
          disabled={busy}
          onClick={() => void enable()}
        >
          {busy ? "Turning on" : "Turn on push on this device"}
        </Button>
      ) : (
        <p className="text-ui text-ink-muted">
          This browser can't receive push notifications. The notification list still works.
        </p>
      )}
      <Outcome error={error} />
      <Loaded<Devices>
        query={devices}
        label="Loading devices"
        rows={2}
        empty={<EmptyState title="No device has push turned on" />}
        isEmpty={(d) => d.items.length === 0}
      >
        {(d) => (
          <ul aria-label="Devices with push" className="flex flex-col">
            {d.items.map((s) => (
              <ListRow
                key={s.id}
                title={s.deviceLabel ?? "A device"}
                detail={
                  <>
                    Added <Time iso={s.createdAt} />
                  </>
                }
                trailing={
                  <Button size="sm" variant="ghost" onClick={() => unsubscribe.mutate({ id: s.id })}>
                    Turn off
                  </Button>
                }
              />
            ))}
          </ul>
        )}
      </Loaded>
      <Outcome error={unsubscribe.error} />
    </Group>
  );
}

export function NotificationsPage() {
  return (
    <Page title="Notifications">
      <Sections>
        <Preferences />
        <Devices />
      </Sections>
    </Page>
  );
}
