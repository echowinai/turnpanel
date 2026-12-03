import { CheckCircleIcon, MinusCircleIcon } from "@heroicons/react/20/solid";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { useStreamTopic, useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { Button, field } from "../design/button";
import { formatBytes } from "../design/format";
import { Group, Loaded, Outcome } from "../design/kit";
import { OutcomeBlock } from "../design/onboarding";
import { Count, Progress, Report } from "../setup/pages/ImportPage";
import { Sheet } from "../shell/Sheet";
import { settingsPath } from "../spaces/workspace-pages";

type Detection = ToolOutput<"import.detect">;
type Folders = { appData?: string; agentsRoot?: string };

/**
 * `/settings/developer/import-v1` (v1-migration.md, screens.md section 8): the v1 import on a page of its own, outside
 * the setup wizard. It says where it looked for v1 and what it found in each place, takes v1's folders by hand when
 * they are somewhere else, then imports with live progress and shows the report.
 */
export function ImportV1Page() {
  const client = useQueryClient();
  const [folders, setFolders] = useState<Folders>({});
  const detect = useTool("import.detect", folders);
  const status = useTool("import.status", {});
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["tool", "import.status"] });
    void client.invalidateQueries({ queryKey: ["tool", "import.report"] });
  };
  const start = useToolMutation("import.start", { onSuccess: refresh });
  useStreamTopic("workspace:import", undefined, refresh);
  const state = status.data?.state ?? "idle";
  const report = useTool("import.report", {}, { enabled: state === "complete" });

  return (
    <Sheet label="Import from v1">
      <div className="mx-auto flex max-w-[72ch] flex-col gap-6 px-4 py-6 sm:px-6">
        <div className="flex flex-col gap-2">
          <Link to={settingsPath("developer")} className="self-start text-ui text-ink-muted hover:text-ink">
            Developer
          </Link>
          <h1 className="font-display text-h2 font-semibold">Import from v1</h1>
          <p className="text-body text-ink-muted">
            Brings over people, spaces, jobs, secrets, models and automations from TurnPanel v1 on this
            machine. v1's files are only read, never changed, and v1 keeps working.
          </p>
        </div>
        {detect.isError ? (
          // A folder named by hand that isn't v1's: say why, and keep the fields so it can be corrected.
          <>
            <Outcome error={detect.error} />
            <ChooseFolders initial={folders} open onLook={setFolders} />
            <Button variant="ghost" className="self-start" onClick={() => setFolders({})}>
              Look in the usual places again
            </Button>
          </>
        ) : (
          <Loaded query={detect} label="Looking for v1" rows={3}>
            {(d) => (
              <>
                <Places detection={d} />
                <ChooseFolders
                  key={`${folders.appData ?? ""}|${folders.agentsRoot ?? ""}`}
                  initial={folders}
                  open={!d.found}
                  onLook={setFolders}
                />
                {d.found ? (
                  <Group title="What comes over">
                    {d.alreadyImported && state === "idle" ? (
                      <OutcomeBlock tone="success" title="This organization was already imported from v1" />
                    ) : null}
                    {state === "idle" && !d.alreadyImported ? (
                      <div className="flex flex-col gap-3">
                        <dl className="grid grid-cols-2 gap-3 rounded-md bg-well p-4 sm:grid-cols-4">
                          <Count label="Spaces" n={d.summary.spaces} />
                          <Count label="People" n={d.summary.people} />
                          <Count label="Conversations" n={d.summary.conversations} />
                          <Count label="Scripts" n={d.summary.scripts} />
                          <Count label="Apps" n={d.summary.apps} />
                          <Count label="Schedules" n={d.summary.schedules} />
                          <Count label="Models" n={d.summary.models} />
                        </dl>
                        <p className="text-ui text-ink-muted">
                          {formatBytes(d.summary.bytes)} of v1 data will be read. It stays where it is.
                        </p>
                        {!d.canRunSpaces ? (
                          <OutcomeBlock tone="warning" title="Regular spaces come over parked">
                            This machine can't run space VMs, so they wait until a node that can runs them.
                          </OutcomeBlock>
                        ) : null}
                      </div>
                    ) : state !== "idle" ? (
                      <Progress status={status.data} collapsed={state === "complete"} />
                    ) : null}
                    {state === "failed" && status.data?.error ? (
                      <OutcomeBlock tone="danger" title="The import stopped">
                        {status.data.error} It carries on from where it stopped: steps that finished are kept,
                        not repeated.
                      </OutcomeBlock>
                    ) : null}
                    <Outcome error={start.error} />
                    {state === "complete" ? (
                      <Loaded query={report} label="Reading the report" rows={3}>
                        {(r) => <Report report={r} />}
                      </Loaded>
                    ) : d.alreadyImported && state === "idle" ? null : (
                      <Button
                        variant="primary"
                        className="self-start"
                        disabled={start.isPending || state === "running"}
                        onClick={() => start.mutate(folders)}
                      >
                        {state === "running"
                          ? "Importing"
                          : start.isPending
                            ? "Starting"
                            : state === "failed"
                              ? "Try again"
                              : "Bring it over"}
                      </Button>
                    )}
                  </Group>
                ) : null}
              </>
            )}
          </Loaded>
        )}
      </div>
    </Sheet>
  );
}

/** Each place looked in, with what was there: the answer to "why does it say there's nothing?". */
function Places({ detection }: { detection: Detection }) {
  // A server older than this page (one that started before an update and hasn't restarted) doesn't list them.
  const checked = detection.checked ?? [];
  return (
    <Group
      title={detection.found ? "v1 was found" : "No v1 install was found"}
      note={
        checked.length === 0
          ? "The server didn't say where it looked. It may be older than this page: restart TurnPanel and look again."
          : detection.found
            ? "These are the places looked in. The import reads the ones marked found."
            : "These are the places looked in. If v1 kept its data somewhere else, name its folders below."
      }
    >
      {checked.length === 0 ? null : (
        <ul aria-label="Places looked in" className="m-0 flex list-none flex-col gap-1 p-0">
          {checked.map((c) => (
            <li key={c.path} className="flex items-start gap-3 rounded-sm bg-well px-3 py-2">
              {c.found ? (
                <CheckCircleIcon aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-accent-deep" />
              ) : (
                <MinusCircleIcon aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-ink-subtle" />
              )}
              <div className="min-w-0">
                <p className="font-mono text-micro text-ink [overflow-wrap:anywhere]">{c.path}</p>
                <p className="text-ui text-ink-muted">
                  {c.what === "app_data" ? "Application data" : "Agents tree"}: {c.note}
                </p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Group>
  );
}

/** v1's folders by hand, for an install kept somewhere detection doesn't look. Empty fields keep the usual places. */
function ChooseFolders({
  initial,
  open,
  onLook,
}: {
  initial: Folders;
  open: boolean;
  onLook: (folders: Folders) => void;
}) {
  const [appData, setAppData] = useState(initial.appData ?? "");
  const [agentsRoot, setAgentsRoot] = useState(initial.agentsRoot ?? "");
  const form = (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        onLook({
          ...(appData.trim() ? { appData: appData.trim() } : {}),
          ...(agentsRoot.trim() ? { agentsRoot: agentsRoot.trim() } : {}),
        });
      }}
    >
      <label className="flex flex-col gap-1 text-ui">
        <span className="font-medium">Application data</span>
        <span className="text-micro text-ink-subtle">
          The folder with settings.json and users.json. On a Mac, ~/Library/Application Support/TurnPanel (or
          ALEX for an older v1).
        </span>
        <input
          className={`${field} font-mono`}
          value={appData}
          onChange={(e) => setAppData(e.target.value)}
          placeholder="/Users/sam/Library/Application Support/TurnPanel"
        />
      </label>
      <label className="flex flex-col gap-1 text-ui">
        <span className="font-medium">Agents tree</span>
        <span className="text-micro text-ink-subtle">
          The folder with agent.json, usually ~/.turnpanel/agents.
        </span>
        <input
          className={`${field} font-mono`}
          value={agentsRoot}
          onChange={(e) => setAgentsRoot(e.target.value)}
          placeholder="/Users/sam/.turnpanel/agents"
        />
      </label>
      <Button type="submit" variant="tonal" className="self-start">
        Look there
      </Button>
    </form>
  );
  return open ? (
    <Group title="Point to v1's folders">{form}</Group>
  ) : (
    <details className="rounded-md bg-well px-4 py-3 text-ui">
      <summary className="cursor-pointer font-medium">Use other folders</summary>
      <div className="mt-3">{form}</div>
    </details>
  );
}
