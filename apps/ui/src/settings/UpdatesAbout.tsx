import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useCan } from "../api/capabilities";
import { toolKey, useApi, useTool, useToolMutation } from "../api/hooks";
import { Button } from "../design/button";
import { Callout, Group, Select, SettingRow, SettingsList } from "../design/kit";
import { VersionLine } from "../developer/build";
import {
  checkForUpdates,
  type DesktopReleaseChannel,
  inDesktopShell,
  installUpdate,
  shellInfo,
} from "../shell/desktop";
import { installServerUpdate, useAppUpdate, useSetAppUpdate } from "./app-update";
import { type FoundUpdate, UpdateDialog } from "./UpdateDialog";

/** Where a release puts the third-party notices next to the web UI (packaging/scripts/generate-notices.mjs). */
export const NOTICES_URL = "/NOTICES.md";

type Found = FoundUpdate | null;

const CHECKS_OFF_WORDS = {
  switched_off: "Update checks are switched off for this organization, so none is made.",
  air_gap: "Air-gapped mode makes no outside calls. Install updates from a file.",
  not_configured:
    "This build has no release channel to check (a build from source). Update it the way you built it.",
} as const;

const PROGRESS_WORDS = {
  requested: "Starting the update",
  downloading: "Downloading and checking",
  installing: "Installing",
} as const;

/**
 * The server's own update, for admins in a browser (distribution.md §4.2): check its release channel, then install
 * from here on a Linux install, or read how this one updates (Docker, the desktop app, by hand).
 */
function CombinedSpaceUpdate({ disabled }: { disabled: boolean }) {
  const client = useQueryClient();
  const spaces = useTool("spaces.list", { includeArchived: false });
  const [spaceId, setSpaceId] = useState("");
  const start = useToolMutation("server.updateSpace", {
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: toolKey("server.updateStatus", null) });
    },
  });
  const choices = (spaces.data?.items ?? []).filter((space) => space.kind === "regular");
  return (
    <>
      <SettingsList label="Combined update">
        <SettingRow
          label="Update TurnPanel and a space"
          hint="Update the server, download its matching image, then restart this space. Running jobs are interrupted. Choose a space on this server."
        >
          <div className="flex flex-wrap items-center gap-2">
            <Select
              label="Space to update"
              value={spaceId}
              onValueChange={setSpaceId}
              options={choices.map((space) => ({ value: space.id, label: space.name }))}
              disabled={disabled || start.isPending}
            />
            <Button
              disabled={!spaceId || disabled || start.isPending}
              onClick={() => start.mutate({ spaceId })}
            >
              {start.isPending ? "Starting update" : "Update TurnPanel and space"}
            </Button>
          </div>
        </SettingRow>
      </SettingsList>
      {start.error ? (
        <Callout tone="danger" role="alert">
          {start.error.message}
        </Callout>
      ) : null}
    </>
  );
}

function ServerUpdate() {
  const api = useApi();
  const client = useQueryClient();
  const status = useTool("server.updateStatus", {}, { refetchInterval: 2_000 });
  const [dialog, setDialog] = useState(false);
  const check = useToolMutation("server.checkUpdate", {
    onSuccess: (next) => {
      client.setQueryData(toolKey("server.updateStatus", null, {}), next);
      setDialog(next.available !== null && next.how === "server");
    },
  });
  const s = status.data;
  if (!s) return null;
  if (s.how === "desktop") return <Callout tone="info">{s.howTo}</Callout>;
  const combinedBusy = Boolean(s.combined && !["done", "failed"].includes(s.combined.state));
  const working = s.progress && s.progress.state in PROGRESS_WORDS ? s.progress : null;
  const failed = s.progress?.state === "failed" ? s.progress : null;
  return (
    <>
      <SettingsList label="Server updates">
        {" "}
        <SettingRow
          label="Server updates"
          hint={`${s.channel} channel${s.checkedAt ? `, checked ${new Date(s.checkedAt).toLocaleString()}` : ""}`}
        >
          {s.checks === "on" ? (
            <Button disabled={check.isPending || working !== null} onClick={() => check.mutate({})}>
              {check.isPending ? "Checking" : "Check for updates"}
            </Button>
          ) : null}
        </SettingRow>
      </SettingsList>
      {s.checks === "on" && s.how === "server" ? (
        <CombinedSpaceUpdate disabled={combinedBusy || working !== null} />
      ) : null}
      {s.checks !== "on" ? <Callout tone="info">{CHECKS_OFF_WORDS[s.checks]}</Callout> : null}
      {check.error || s.checkError ? (
        <p role="alert" className="text-ui text-error-ink">
          {check.error?.message ?? s.checkError}
        </p>
      ) : null}
      {working ? (
        <p role="status" className="text-ui text-ink-muted">
          {PROGRESS_WORDS[working.state as keyof typeof PROGRESS_WORDS]} {working.version}. The server
          restarts when it is done.
        </p>
      ) : null}
      {s.combined ? (
        <Callout
          tone={s.combined.state === "failed" ? "danger" : s.combined.state === "done" ? "success" : "info"}
          role={s.combined.state === "failed" ? "alert" : "status"}
          title={`Combined update: ${s.combined.state}`}
        >
          Server {s.combined.version}, image {s.combined.imageVersion}, space {s.combined.spaceId}.
          {s.combined.message ? ` ${s.combined.message}` : " This run continues after the server restarts."}
        </Callout>
      ) : null}
      {failed ? (
        <Callout tone="danger" role="alert" title={`Updating to ${failed.version} failed`}>
          {failed.message}
        </Callout>
      ) : null}
      {s.available ? (
        s.how === "server" ? (
          <Callout tone="success" title={`Version ${s.available.version} is available`}>
            <span className="mt-2 block">
              <Button variant="primary" disabled={working !== null} onClick={() => setDialog(true)}>
                What's new
              </Button>
            </span>
          </Callout>
        ) : (
          <Callout tone="info" title={`Version ${s.available.version} is available`}>
            {s.howTo}
          </Callout>
        )
      ) : s.checkedAt && !s.checkError ? (
        <p role="status" className="text-ui text-ink-muted">
          This server has the newest version.
        </p>
      ) : null}
      {s.available && s.how === "server" ? (
        <UpdateDialog
          open={dialog}
          onOpenChange={setDialog}
          current={s.current}
          found={{ version: s.available.version, notes: s.available.notes }}
          channel={s.channel}
          kind="server"
          onInstall={async () => {
            try {
              await installServerUpdate(api, s.available?.version ?? "");
            } finally {
              void client.invalidateQueries({ queryKey: toolKey("server.updateStatus", null) });
            }
          }}
        />
      ) : null}
    </>
  );
}

/** Version and updates (v1's Settings > Updates, with its install step). The desktop app installs its own; a Linux server installs from here. */
export function UpdatesGroup() {
  const can = useCan();
  const settings = useTool("settings.get", {}, { enabled: can("settings.get") });
  const [info, setInfo] = useState<{ version: string; platform: string } | null>(null);
  const [checked, setChecked] = useState<{ channel: DesktopReleaseChannel | undefined; result: Found }>();
  // An offer the background check already found shows here before anyone presses the button.
  const { found: offered, desktopChannel } = useAppUpdate();
  const candidate = checked && checked.channel === desktopChannel ? checked.result : (offered ?? undefined);
  const setAppUpdate = useSetAppUpdate(desktopChannel);
  const [busy, setBusy] = useState<"check" | "install" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState(false);
  const desktop = inDesktopShell();
  // The server's setting wins: when update checks are off, the shell isn't asked either.
  const airGap = settings.data?.airGap === true;
  const checksOff = settings.data?.updates.checks === false || airGap;
  // In a browser the server's own offer shows once, in ServerUpdate above; this block is the desktop app's.
  const found = checksOff || !desktop ? undefined : candidate;

  useEffect(() => {
    void shellInfo()
      .then(setInfo)
      .catch(() => undefined);
  }, []);

  const run = async (kind: "check" | "install") => {
    setBusy(kind);
    setError(null);
    try {
      if (checksOff) return;
      if (kind === "check") {
        const next = await checkForUpdates(desktopChannel);
        setChecked({ channel: desktopChannel, result: next });
        setAppUpdate(next);
        setDialog(next !== null);
      } else await installUpdate(desktopChannel);
    } catch (e) {
      setError(typeof e === "string" ? e : e instanceof Error ? e.message : "The update check failed.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <Group title="Version">
      <SettingsList label="Version">
        <SettingRow label="TurnPanel server" hint={<VersionLine />} />
        <SettingRow
          label="TurnPanel desktop"
          hint={
            desktop
              ? `Version ${info?.version ?? "..."}${info ? ` on ${info.platform}` : ""}`
              : "You are using TurnPanel in a browser. It updates with the server."
          }
        >
          {desktop ? (
            <Button disabled={busy !== null || checksOff} onClick={() => void run("check")}>
              {busy === "check" ? "Checking" : "Check for updates"}
            </Button>
          ) : null}
        </SettingRow>
      </SettingsList>
      {!desktop && can("server.updateStatus") ? <ServerUpdate /> : null}
      {checksOff ? (
        <Callout tone="info">{airGap ? CHECKS_OFF_WORDS.air_gap : CHECKS_OFF_WORDS.switched_off}</Callout>
      ) : null}
      {found === null ? (
        <p role="status" className="text-ui text-ink-muted">
          You have the newest version.
        </p>
      ) : found ? (
        <Callout tone="success" title={`Version ${found.version} is available`}>
          <span className="mt-2 block">
            <Button variant="primary" onClick={() => setDialog(true)}>
              What's new
            </Button>
          </span>
        </Callout>
      ) : null}
      {found ? (
        <UpdateDialog
          open={dialog}
          onOpenChange={setDialog}
          current={info?.version ?? null}
          found={found}
          channel={settings.data?.updates.channel}
          onInstall={() => installUpdate(desktopChannel)}
        />
      ) : null}
      {error ? (
        <p role="alert" className="text-ui text-error-ink">
          {error}
        </p>
      ) : null}
    </Group>
  );
}

type Notices = { state: "idle" } | { state: "loading" } | { state: "none" } | { state: "text"; text: string };

/** About: what this is made of and the third-party notices a release ships (distribution.md section 6). */
export function AboutGroup() {
  const [info, setInfo] = useState<{ version: string; platform: string } | null>(null);
  const [notices, setNotices] = useState<Notices>({ state: "idle" });

  useEffect(() => {
    void shellInfo()
      .then(setInfo)
      .catch(() => undefined);
  }, []);

  const load = async () => {
    setNotices({ state: "loading" });
    try {
      const res = await fetch(NOTICES_URL, { headers: { accept: "text/markdown, text/plain" } });
      const type = res.headers.get("content-type") ?? "";
      // The server answers an unknown page with the app itself, which is not a notices file.
      if (!res.ok || type.includes("text/html")) return setNotices({ state: "none" });
      setNotices({ state: "text", text: await res.text() });
    } catch {
      setNotices({ state: "none" });
    }
  };

  return (
    <Group title="About">
      <SettingsList label="About TurnPanel">
        <SettingRow label="TurnPanel" hint="Your own AI platform, running on your own computers." />
        {info ? <SettingRow label="Desktop app" hint={`Version ${info.version}, ${info.platform}`} /> : null}
        <SettingRow
          label="Components"
          hint="The web app, the server on your computer, the space VM runtime (with a Linux kernel under GPL-2.0, whose source ships with every release) and the desktop app."
        />
        <SettingRow label="Third-party notices" hint="The licences of the software inside this release.">
          <Button disabled={notices.state === "loading"} onClick={() => void load()}>
            {notices.state === "text" ? "Reload" : "Show notices"}
          </Button>
        </SettingRow>
      </SettingsList>
      {notices.state === "none" ? (
        <Callout tone="info">
          This build doesn't include the notices file. Release builds ship it as NOTICES.md beside the app,
          generated from the lockfiles.
        </Callout>
      ) : null}
      {notices.state === "text" ? (
        <section aria-label="Third-party notices">
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-md bg-well p-4 font-mono text-micro">
            {notices.text}
          </pre>
        </section>
      ) : null}
    </Group>
  );
}
