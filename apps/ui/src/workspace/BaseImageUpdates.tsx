import { useQueries, useQueryClient } from "@tanstack/react-query";
import type { Space } from "@turnpanel/api";
import { useState } from "react";
import { canUse, useVisibleTools } from "../api/capabilities";
import { toolKey, useApi, useStreamTopic, useTool, useToolMutation } from "../api/hooks";
import { useSession } from "../auth/session";
import { Button } from "../design/button";
import { formatBytes, pluralise } from "../design/format";
import { Callout, ConfirmDialog, Group, ListRow, Meter, SettingRow, SettingsList } from "../design/kit";
import { SpaceGlyph } from "../rail/SpaceTile";
import { imageBehind } from "../spaces/image";

type Result =
  | { kind: "updating" }
  | { kind: "updated"; version: string }
  | { kind: "rolledBack"; version: string }
  | { kind: "failed"; message: string };

const runningWords = (n: number) => (n === 0 ? "no jobs running" : `${pluralise(n, "job")} running`);

const downloading = (m: { baseImage: { download: { state: string } } } | undefined): boolean =>
  m?.baseImage.download.state === "downloading" || m?.baseImage.download.state === "verifying";

/** The machine's image: what it has, and a newer published one with Download and its real progress. */
function MachineImage() {
  const client = useQueryClient();
  const machine = useTool(
    "machine.get",
    {},
    { refetchInterval: (q) => (downloading(q.state.data) ? 2000 : false) },
  );
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["tool", "machine.get"] });
    void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
  };
  const download = useToolMutation("baseImage.download", { onSuccess: refresh });
  // Progress arrives as events; each one re-reads the machine so the figures shown are the server's own.
  useStreamTopic("workspace:image", undefined, refresh);
  const m = machine.data;
  if (!m) return null;
  const d = m.baseImage.download;
  const working = downloading(m);
  const { available, current, downloadUnavailable } = m.baseImage;
  const hint = working
    ? d.state === "verifying"
      ? "Checking the signature and the hash."
      : `${formatBytes(d.receivedBytes)}${d.totalBytes ? ` of ${formatBytes(d.totalBytes)}` : ""} downloaded.`
    : available
      ? (downloadUnavailable ??
        (current ? `This machine has ${current}.` : "This machine has no base image yet."))
      : (downloadUnavailable ?? "Nothing newer is published.");
  return (
    <SettingsList label="Base image on this machine">
      <SettingRow
        label={
          available
            ? `Base image ${available} is available`
            : current
              ? `${current} is the newest base image`
              : "No base image on this machine"
        }
        hint={hint}
      >
        {available && !working && !downloadUnavailable ? (
          <Button size="sm" variant="tonal" disabled={download.isPending} onClick={() => download.mutate({})}>
            Download {available}
          </Button>
        ) : null}
      </SettingRow>
      {working ? (
        <div className="px-4 pb-3">
          <Meter
            label="Base image download"
            warn={false}
            value={d.receivedBytes}
            max={d.totalBytes ?? Math.max(d.receivedBytes, 1)}
          />
        </div>
      ) : null}
      {d.state === "failed" && d.error ? (
        <Callout tone="danger" role="alert" title="The download stopped">
          {d.error}
        </Callout>
      ) : null}
      {download.error ? (
        <Callout tone="danger" role="alert">
          {download.error.message}
        </Callout>
      ) : null}
    </SettingsList>
  );
}

function resultWords(r: Result): string {
  switch (r.kind) {
    case "updating":
      return "Updating";
    case "updated":
      return `Updated to ${r.version}`;
    case "rolledBack":
      return `Rolled back to ${r.version}: the new image didn't boot`;
    case "failed":
      return `Not updated: ${r.message}`;
  }
}

/** Spaces behind their node's newest image, updated one by one or all in turn. */
function SpaceImages() {
  const api = useApi();
  const client = useQueryClient();
  const session = useSession();
  const visible = useVisibleTools();
  const spaces = useTool("spaces.list", {}, {});
  const [results, setResults] = useState<Record<string, Result>>({});
  const [confirm, setConfirm] = useState(false);
  const [all, setAll] = useState(false);

  const regular = (spaces.data?.items ?? []).filter((s) => s.kind === "regular");
  const behind = regular.filter(imageBehind);
  // A space that was just updated stays in the list with its result until the page is left.
  const rows = regular.filter((s) => behind.includes(s) || results[s.id]);
  const may = (s: Space) =>
    session.data ? canUse("space.image.update", { me: session.data, space: s, visible }) : false;
  const jobs = useQueries({
    queries: rows.map((s) => ({
      queryKey: toolKey("jobs.list", s.id, {}),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.callTool("jobs.list", {}, { space: s.id, signal }),
    })),
  });
  const jobsOf = (id: string) => jobs[rows.findIndex((s) => s.id === id)];
  /** Running jobs in a space, or null while its list is loading or when it could not be read. */
  const runningOf = (id: string): number | null => {
    const page = jobsOf(id)?.data;
    if (!page) return null;
    return page.items.filter((j) => j.status === "running" || j.status === "waiting").length;
  };

  const set = (id: string, r: Result) => setResults((prev) => ({ ...prev, [id]: r }));
  async function update(s: Space): Promise<void> {
    set(s.id, { kind: "updating" });
    try {
      const out = await api.callTool("space.image.update", {}, { space: s.id });
      set(s.id, { kind: out.rolledBack ? "rolledBack" : "updated", version: out.imageVersion });
    } catch (e) {
      set(s.id, { kind: "failed", message: e instanceof Error ? e.message : "The update failed." });
    }
    void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
    void client.invalidateQueries({ queryKey: ["tool", "spaces.get"] });
  }
  async function updateAll(list: Space[]): Promise<void> {
    setAll(true);
    for (const s of list) await update(s);
    setAll(false);
  }

  const inFlight = all || Object.values(results).some((r) => r.kind === "updating");
  const pending = behind.filter((s) => may(s) && (!results[s.id] || results[s.id]?.kind === "failed"));
  const upToDate = regular.length - rows.length;
  const totalRunning = pending.reduce((n, s) => n + (runningOf(s.id) ?? 0), 0);
  // Until every list has been read, "no jobs are running" would be a guess: say so instead, and hold the button.
  const checking = pending.some((s) => runningOf(s.id) === null && jobsOf(s.id)?.isPending !== false);
  const unchecked = !checking && pending.some((s) => runningOf(s.id) === null);
  const stopWords = "Each gets a stop request and 10 seconds, then becomes interrupted.";
  const runningSentence = checking
    ? "Checking for running jobs…"
    : unchecked
      ? `Couldn't check every space for running jobs. If any are running, they get a stop request and 10 seconds, then become interrupted.`
      : totalRunning === 0
        ? "No jobs are running."
        : `${pluralise(totalRunning, "job")} ${totalRunning === 1 ? "is" : "are"} running. ${stopWords}`;
  const rowRunningWords = (id: string) => {
    const n = runningOf(id);
    if (n !== null) return runningWords(n);
    return jobsOf(id)?.isPending !== false ? "checking jobs…" : "couldn't check jobs";
  };

  return (
    <>
      {rows.length > 0 ? (
        <SettingsList label="Spaces behind the newest image">
          <SettingRow
            label={
              behind.length > 0
                ? `${pluralise(behind.length, "space")} ${behind.length === 1 ? "is" : "are"} behind`
                : "Updates finished"
            }
            hint="Each restarts on the new image and keeps the old one to go back to."
          >
            {pending.length > 1 ? (
              <Button size="sm" variant="tonal" disabled={inFlight} onClick={() => setConfirm(true)}>
                Update all ({pending.length})
              </Button>
            ) : null}
          </SettingRow>
          <ul aria-label="Spaces behind" className="flex flex-col">
            {rows.map((s) => {
              const r = results[s.id];
              const n = runningOf(s.id);
              return (
                <ListRow
                  key={s.id}
                  stackTrailing
                  leading={<SpaceGlyph space={s} size="sm" />}
                  title={s.name}
                  detail={
                    r ? (
                      <span role="status" className={r.kind === "updated" ? "" : "text-warning-ink"}>
                        {resultWords(r)}
                      </span>
                    ) : (
                      <>
                        <span className="font-mono">
                          {s.imageVersion} → {s.latestImageVersion}
                        </span>
                        {n !== null && n > 0 ? (
                          <span className="text-warning-ink">{`, ${runningWords(n)}`}</span>
                        ) : null}
                      </>
                    )
                  }
                  trailing={
                    may(s) && behind.includes(s) && (!r || r.kind === "failed") ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`${r ? "Try again for" : "Update"} ${s.name}`}
                        disabled={inFlight}
                        onClick={() => void update(s)}
                      >
                        {r ? "Try again" : "Update"}
                      </Button>
                    ) : null
                  }
                />
              );
            })}
          </ul>
        </SettingsList>
      ) : null}
      {upToDate > 0 ? (
        <p className="text-ui text-ink-muted">
          {upToDate === 1 ? "1 space is" : `${upToDate} spaces are`} on the newest image.
        </p>
      ) : null}
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Update ${pluralise(pending.length, "space")}?`}
        confirmLabel={`Update ${pluralise(pending.length, "space")}`}
        confirmDisabled={checking}
        onConfirm={() => {
          setConfirm(false);
          void updateAll(pending);
        }}
      >
        <p>
          They update one after another. Each restarts on the newest image with an empty system layer, and
          keeps the old image to go back to. {runningSentence}
        </p>
        <ul aria-label="Spaces to update" className="flex flex-col gap-1">
          {pending.map((s) => (
            <li key={s.id} className="flex flex-wrap justify-between gap-x-3 text-ui">
              <span className="font-medium text-ink">{s.name}</span>
              <span className="text-ink-muted">{rowRunningWords(s.id)}</span>
            </li>
          ))}
        </ul>
      </ConfirmDialog>
    </>
  );
}

/** Settings > Updates > Base images (screens.md section 7). Workspace admins only; the caller places it. */
export function BaseImageUpdates() {
  return (
    <Group
      title="Base images"
      note="Every space boots from a base image. A newer one is downloaded once to this machine, then each space updates when you choose."
    >
      <MachineImage />
      <SpaceImages />
    </Group>
  );
}
