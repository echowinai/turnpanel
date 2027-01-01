import { CheckIcon, ExclamationTriangleIcon } from "@heroicons/react/20/solid";
import { CubeTransparentIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { HARNESS_CATALOGUE, type Space } from "@turnpanel/api";
import { useEffect, useRef, useState } from "react";
import { useApi, useTool } from "../../api/hooks";
import { Button, field } from "../../design/button";
import { pluralise } from "../../design/format";
import { IconField } from "../../design/IconField";
import { Labeled } from "../../design/kit";
import { OutcomeBlock, Rise, StepFooter, StepHeading } from "../../design/onboarding";
import { HarnessLogo } from "../../harnesses/HarnessLogo";
import { HostFolderPicker } from "../../settings/HostFolderPicker";
import { inDesktopShell, pickFolder } from "../../shell/desktop";
import {
  containerUnavailable,
  effectiveRuntime,
  hostAllowed,
  noSpaceHere,
  type SpaceRuntime,
  SpaceRuntimeChoice,
  sandboxes,
  sandboxUnavailable,
} from "../../spaces/NewSpaceDialog";
import { ResourceChoiceFields, useResourceChoice } from "../../spaces/resources";
import { AgentGrid } from "../AgentGrid";
import { SpaceDiagram } from "../art";
import { useSetup } from "../context";
import { useSandboxDownload } from "../ImageDownload";
import { readStart, repoUrl, type StartingPoint, StartingPoints, writeStart } from "../starting-point";

type RowState = { state: "waiting" | "installing" | "done" | "failed"; note?: string };

const labelOf = (id: string): string => HARNESS_CATALOGUE.find((h) => h.id === id)?.label ?? id;

/**
 * The first space (screens.md sections 3.1 step 4 and 3.2 step 6): one card with good defaults already filled.
 * Its primary button creates the space and installs the chosen agents, each with its own real state. Personal
 * chose the agents on the page before; Server chooses them here, above the card. Whether the space exists comes
 * from the server, so a reload after creating it shows the installs still to do instead of offering to create it again.
 */
export function FirstSpacePage() {
  const api = useApi();
  const client = useQueryClient();
  const { variant, firstSpace, computer, picked, setPicked, advance, back, skipCost } = useSetup();
  const personal = variant === "personal";
  const machine = useTool("machine.get", {});
  const sandbox = useSandboxDownload();
  const [name, setName] = useState(personal ? "My projects" : "Team");
  const [icon, setIcon] = useState(personal ? "\u{1F4C1}" : "\u{1F465}");
  // Null until the person picks: a container where the machine can run one, else a VM (space-runtime.md 9.1).
  const [chosen, setRuntime] = useState<SpaceRuntime | null>(null);
  const [understood, setUnderstood] = useState(false);
  const [other, setOther] = useState(false);
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<Space | null>(null);
  const [description, setDescription] = useState("");
  const [start, setStart] = useState<StartingPoint>(readStart);
  const [folders, setFolders] = useState<{ path: string; mode: "ro" | "rw" }[]>([]);
  const [browsing, setBrowsing] = useState(false);
  const [folderNote, setFolderNote] = useState<string | null>(null);
  const desktop = inDesktopShell();
  const addFolder = (path: string) => {
    setFolderNote(null);
    setFolders((f) => (f.some((x) => x.path === path) ? f : [...f, { path, mode: "rw" }]));
  };
  const space = firstSpace ?? created;
  // A workspace that has its first space already (a replay, or coming back) shows its real name and icon, still
  // editable: Continue saves a change.
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || !firstSpace) return;
    seeded.current = true;
    setName(firstSpace.name);
    if (firstSpace.icon) setIcon(firstSpace.icon);
  }, [firstSpace]);
  const renamed = Boolean(space) && (name.trim() !== space?.name || (icon || null) !== (space?.icon ?? null));
  const saveName = async (): Promise<boolean> => {
    if (!space || !renamed) return true;
    if (!name.trim()) {
      setError("Give the space a name.");
      return false;
    }
    try {
      await api.callTool("spaces.update", { name: name.trim(), icon: icon || null }, { space: space.id });
      void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "The new name wasn't saved. Try again.");
      return false;
    }
  };
  const next = async () => {
    if (await saveName()) advance("first-space", "done");
  };
  const harnesses = useTool("harnesses.list", {}, { space: space?.id, enabled: Boolean(space) });
  const installed = new Set((harnesses.data?.items ?? []).filter((h) => h.installed).map((h) => h.id));

  const unavailable = sandboxUnavailable(machine.data);
  // Where the deployment closes the host (TurnPanel Cloud), the first space is a sandbox and nothing else.
  const host = hostAllowed(machine.data);
  const noSpace = noSpaceHere(machine.data);
  // With the host closed and one sandbox (a TurnPanel Cloud computer's containers) there is nothing to choose or say.
  const choosing =
    !machine.isPending &&
    (personal ||
      host ||
      Boolean(noSpace) ||
      sandboxes(machine.data).length > 1 ||
      Boolean(containerUnavailable(machine.data)));
  const runtime: SpaceRuntime = effectiveRuntime(chosen ?? "container", machine.data);
  // Its size: the default (a container uncapped, a VM Standard) unless the person opens Resources and picks another.
  const resources = useResourceChoice(!space && runtime !== "host" && Boolean(machine.data), runtime);
  const stateOf = (id: string): RowState =>
    rows[id] ?? (installed.has(id) ? { state: "done" } : { state: "waiting" });
  const pending = picked.filter((id) => stateOf(id).state !== "done");
  const finished = Boolean(space) && pending.length === 0;
  // A sandbox boots from the base image, so making one waits for its download (shown under the page).
  const awaitingImage = !space && runtime !== "host" && sandbox.waiting;
  const blocked =
    !space &&
    (!name.trim() ||
      Boolean(noSpace) ||
      (runtime === "host" && !understood) ||
      (runtime !== "host" && resources.check.errors.length > 0) ||
      (start.kind === "repo" && !repoUrl(start.repo)));

  const run = async () => {
    setBusy(true);
    setError(null);
    if (!(await saveName())) {
      setBusy(false);
      return;
    }
    let target = space;
    if (!target) {
      try {
        target = await api.callTool("spaces.create", {
          name: name.trim(),
          ...(icon ? { icon } : {}),
          // While the machine is unknown and the default stands, the server picks.
          ...(machine.data || chosen ? { runtime } : {}),
          ...(runtime === "host" ? { hostRisksAccepted: true } : { ...resources.input }),
        });
        setCreated(target);
        writeStart(start);
      } catch (e) {
        // The server records the space before it starts it, so a refusal to start can leave the space behind.
        setError(e instanceof Error ? e.message : "The space didn't start. Try again.");
        void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
        setBusy(false);
        return;
      }
      void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
      if (description.trim())
        await api
          .callTool("space.settings.set", { description: description.trim() }, { space: target.id })
          .catch(() => setFolderNote("The description wasn't saved. Add it from the space's settings."));
      const refused: string[] = [];
      if (runtime !== "host") {
        for (const f of folders) {
          try {
            await api.callTool("space.folders.add", { hostPath: f.path, mode: f.mode }, { space: target.id });
          } catch (e) {
            refused.push(`${f.path}: ${e instanceof Error ? e.message : "it wasn't shared"}`);
          }
        }
      }
      if (refused.length > 0) setFolderNote(`Some folders weren't shared. ${refused.join(" ")}`);
    }
    for (const id of pending) {
      setRows((r) => ({ ...r, [id]: { state: "installing" } }));
      try {
        await api.callTool("harnesses.install", { harness: id }, { space: target.id });
        setRows((r) => ({ ...r, [id]: { state: "done" } }));
      } catch (e) {
        setRows((r) => ({
          ...r,
          [id]: { state: "failed", note: e instanceof Error ? e.message : "It didn't install." },
        }));
      }
    }
    void client.invalidateQueries({ queryKey: ["tool", "harnesses.list"] });
    setBusy(false);
  };

  const primary = finished
    ? personal
      ? "Continue to sign in"
      : "Continue"
    : busy
      ? space
        ? "Installing"
        : "Creating your space"
      : space
        ? Object.values(rows).some((r) => r.state === "failed")
          ? "Try again"
          : `Install ${pluralise(pending.length, "agent", "agents")}`
        : picked.length > 0
          ? `${personal ? "Create my space" : "Create the space"} and install ${pluralise(picked.length, "agent", "agents")}`
          : personal
            ? "Create my space"
            : "Create the space";

  return (
    <>
      <StepHeading
        title={personal ? "Your first space" : "Agents and the first space"}
        intro={
          computer && !space
            ? computer.name +
              " is already a space. Create a separate project here or continue with the computer. Jobs there run with the computer account’s access."
            : personal
              ? "Good defaults are filled in. Change anything you like."
              : "Choose the agents your team uses, then name the first space. Each person signs in to the agents with their own account, later."
        }
      />
      {personal ? (
        <Rise>
          <div className="flex flex-col gap-3 rounded-lg border border-line bg-sheet p-2.5 sm:flex-row sm:items-center">
            <SpaceDiagram />
            <p className="px-1.5 pb-1 text-ui text-ink-muted sm:py-1 sm:pr-3">
              <span className="block text-body font-semibold text-ink">What a space is</span>A home for a
              project, a team or anything you do. Your agents work in it, with its own files, memory and
              tools.
            </p>
          </div>
        </Rise>
      ) : null}
      {personal ? null : (
        <Rise>
          <AgentGrid picked={picked} onChange={setPicked} disabled={busy || Boolean(space)} />
        </Rise>
      )}
      <Rise>
        <form
          id="space-form"
          className="flex flex-col gap-5 rounded-lg border border-line bg-sheet p-4 sm:p-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (!blocked && !busy) void run();
          }}
        >
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="grid size-12 shrink-0 place-items-center rounded-md bg-well text-h3"
            >
              {icon || <CubeTransparentIcon className="size-6 text-ink-subtle" />}
            </span>
            <div className="min-w-0 flex-1">
              <Labeled label="Name your space" hint="You can add more spaces later.">
                <input
                  className={field}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                  maxLength={80}
                  disabled={busy}
                />
              </Labeled>
            </div>
          </div>
          {space ? null : (
            <Labeled label="Description (optional)" hint="What the space is for. Its agents read it.">
              <textarea
                className={`${field} h-auto min-h-16 py-3`}
                value={description}
                maxLength={2000}
                onChange={(e) => setDescription(e.target.value)}
                disabled={busy}
              />
            </Labeled>
          )}
          {busy ? null : (
            <SpaceExamples
              teamsFirst={!personal}
              onPick={(example) => {
                setName(example.name);
                setIcon(example.icon);
              }}
            />
          )}
          {busy ? null : (
            <details className="group flex flex-col gap-2">
              <summary className="w-fit cursor-pointer rounded-xs text-ui font-medium link">
                Change the icon
              </summary>
              <div className="mt-2 flex flex-col gap-2">
                <label htmlFor="space-icon" className="text-ui font-medium text-ink-muted">
                  Icon (optional)
                </label>
                <IconField id="space-icon" value={icon} onChange={setIcon} placeholder="M" />
              </div>
            </details>
          )}

          {space || !choosing ? null : personal && !unavailable && !other ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-start gap-3 rounded-md border border-splash bg-[color-mix(in_oklab,var(--color-splash)_6%,var(--color-sheet))] p-3">
                <CubeTransparentIcon aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-splash-ink" />
                <p className="flex min-w-0 flex-1 flex-col gap-0.5 text-ui text-ink-muted">
                  <span className="flex flex-wrap items-center gap-2 text-body font-semibold text-ink">
                    In a sandbox
                    <span className="rounded-full bg-accent/20 px-2 py-0.5 text-micro font-medium text-accent-deep">
                      Recommended
                    </span>
                  </span>
                  A small, separate computer inside yours. Agents can't touch the rest of it.
                </p>
              </div>
              {host ? (
                <button
                  type="button"
                  className="self-start rounded-xs px-1 text-ui font-medium link"
                  onClick={() => setOther(true)}
                >
                  Run it on this computer instead
                </button>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {noSpace ? (
                <OutcomeBlock tone="danger" title="No sandbox on this computer">
                  {noSpace}
                </OutcomeBlock>
              ) : null}
              <SpaceRuntimeChoice
                runtime={runtime}
                onRuntimeChange={(r) => {
                  setRuntime(r);
                  if (r !== "host") {
                    setUnderstood(false);
                    if (personal) setOther(false);
                  }
                }}
                understood={understood}
                onUnderstoodChange={setUnderstood}
                vmUnavailable={unavailable}
                available={sandboxes(machine.data)}
                note={containerUnavailable(machine.data)}
                host={host}
              />
            </div>
          )}

          {!space && runtime !== "host" && machine.data && (runtime === "vm" || runtime === "container") ? (
            <ResourceChoiceFields choice={resources} sandbox={runtime} />
          ) : null}

          {space ? null : <StartingPoints value={start} onChange={setStart} disabled={busy} />}

          {awaitingImage ? (
            <p role="status" className="text-micro text-ink-subtle">
              The space environment is still downloading (shown below). You can create the space now: it
              starts by itself once the download is done.
            </p>
          ) : null}

          {personal && host && !space && runtime !== "host" ? (
            <div className="flex flex-col gap-2 border-t border-line pt-4">
              <p className="text-ui font-semibold text-ink-subtle">Share folders (optional)</p>
              <p className="text-ui text-ink-muted">Let your agents work on a folder from this computer.</p>
              {folders.length > 0 ? (
                <ul aria-label="Shared folders" className="flex flex-col gap-1.5">
                  {folders.map((f) => (
                    <li
                      key={f.path}
                      className="flex min-w-0 flex-wrap items-center gap-2 rounded-sm bg-well px-3 py-2"
                    >
                      <span className="w-full min-w-0 font-mono text-ui text-ink [overflow-wrap:anywhere] sm:w-auto sm:flex-1">
                        {f.path}
                      </span>
                      <select
                        aria-label={`Access to ${f.path}`}
                        className={`${field} !h-8 !w-auto`}
                        value={f.mode}
                        onChange={(e) =>
                          setFolders((all) =>
                            all.map((x) =>
                              x.path === f.path ? { ...x, mode: e.target.value as "ro" | "rw" } : x,
                            ),
                          )
                        }
                      >
                        <option value="rw">Can edit</option>
                        <option value="ro">Read only</option>
                      </select>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Stop sharing ${f.path}`}
                        onClick={() => setFolders((all) => all.filter((x) => x.path !== f.path))}
                      >
                        Remove
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="neutral" onClick={() => setBrowsing(true)}>
                  Add a folder
                </Button>
                {desktop ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      void pickFolder("Choose a folder to share").then(
                        (p) => p && addFolder(p),
                        () => setFolderNote("The folder picker didn't open."),
                      )
                    }
                  >
                    Use the system dialog
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {space || picked.length > 0 ? (
            <div className="flex flex-col gap-2 border-t border-line pt-4">
              <p className="text-ui font-semibold text-ink-subtle">
                {space ? "Agents" : "Will be installed in it"}
              </p>
              <ul aria-label="Install progress" className="flex flex-col gap-1.5">
                <AgentRow id="pi" state={{ state: "done" }} note="Built in, needs a model" />
                {picked.map((id) => (
                  <AgentRow key={id} id={id} state={stateOf(id)} />
                ))}
              </ul>
              {busy ? (
                <p className="text-micro text-ink-subtle">Each agent downloads in a minute or two.</p>
              ) : null}
            </div>
          ) : null}
        </form>
      </Rise>
      {error ? (
        <Rise>
          <OutcomeBlock tone="danger" title="The space didn't start">
            {error}
          </OutcomeBlock>
        </Rise>
      ) : null}
      {folderNote ? (
        <Rise>
          <OutcomeBlock tone="warning" title="A folder wasn't shared">
            {folderNote}
          </OutcomeBlock>
        </Rise>
      ) : null}
      <HostFolderPicker
        open={browsing}
        onOpenChange={setBrowsing}
        onChoose={(p) => {
          addFolder(p);
          setBrowsing(false);
        }}
      />
      {space && Object.values(rows).some((r) => r.state === "failed") ? (
        <Rise>
          <OutcomeBlock tone="warning" title="Not everything installed">
            You can try again, or carry on and install the rest later from the space's Tools page.
          </OutcomeBlock>
        </Rise>
      ) : null}
      <StepFooter
        onBack={busy ? undefined : () => back("first-space")}
        onSkip={space || busy ? undefined : () => advance("first-space", "skipped")}
        skipLabel={computer ? "Use this computer" : "Skip for now"}
        skipNote={computer ? "You can add a separate space later." : skipCost("first-space")}
        secondary={
          space && !finished && !busy ? (
            <Button variant="ghost" onClick={() => void next()}>
              Continue anyway
            </Button>
          ) : null
        }
        primary={
          finished ? (
            <Button variant="primary" onClick={() => void next()}>
              {primary}
            </Button>
          ) : (
            <Button
              variant="primary"
              disabled={busy || blocked}
              onClick={() => (space ? void run() : undefined)}
              type={space ? "button" : "submit"}
              form={space ? undefined : "space-form"}
            >
              {primary}
            </Button>
          )
        }
      />
    </>
  );
}

/** One agent with its real state: waiting, installing, installed or failed. */
function AgentRow({ id, state, note }: { id: string; state: RowState; note?: string }) {
  const word = { waiting: "Waiting", installing: "Installing", done: "Installed", failed: "Didn't install" }[
    state.state
  ];
  return (
    <li className="flex min-w-0 items-center gap-3 rounded-sm bg-well px-3 py-2">
      <HarnessLogo id={id} label={labelOf(id)} className="size-5 shrink-0" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-ui font-medium text-ink">{labelOf(id)}</span>
        {state.note || note ? (
          <span className="text-micro text-ink-subtle [overflow-wrap:anywhere]">{state.note ?? note}</span>
        ) : null}
      </span>
      <span
        className={`inline-flex shrink-0 items-center gap-1.5 text-micro font-medium ${
          state.state === "done"
            ? "text-accent-deep"
            : state.state === "failed"
              ? "text-error-ink"
              : "text-ink-subtle"
        }`}
      >
        {state.state === "done" ? (
          <CheckIcon aria-hidden="true" className="size-4" />
        ) : state.state === "failed" ? (
          <ExclamationTriangleIcon aria-hidden="true" className="size-4" />
        ) : state.state === "installing" ? (
          <span
            aria-hidden="true"
            className="size-3.5 animate-spin rounded-full border-2 border-splash/30 border-t-splash motion-reduce:animate-none"
          />
        ) : null}
        {word}
      </span>
    </li>
  );
}

/** What a space can be, as names to tap: each fills the name and icon, so the idea of a space is concrete. */
const SPACE_EXAMPLES = {
  projects: [
    { name: "TurnPanel", icon: "🧭" },
    { name: "iPhone app", icon: "📱" },
  ],
  teams: [
    { name: "Marketing", icon: "📈" },
    { name: "GTM", icon: "🎯" },
  ],
  anything: [
    { name: "Research", icon: "🔬" },
    { name: "Personal finances", icon: "💰" },
  ],
} as const;

function SpaceExamples({
  teamsFirst,
  onPick,
}: {
  teamsFirst: boolean;
  onPick: (example: { name: string; icon: string }) => void;
}) {
  const { projects, teams, anything } = SPACE_EXAMPLES;
  const items = teamsFirst ? [...teams, ...projects, ...anything] : [...projects, ...teams, ...anything];
  return (
    <fieldset className="m-0 flex min-w-0 flex-wrap items-center gap-2 border-0 p-0">
      <legend className="sr-only">Ideas for a space</legend>
      {items.map((e) => (
        <button
          key={e.name}
          type="button"
          onClick={() => onPick(e)}
          className="inline-flex h-8 items-center gap-1.5 rounded-full bg-well px-3 text-ui text-ink transition-colors duration-100 hover:bg-wash focus-visible:outline-2 focus-visible:outline-primary coarse:h-10"
        >
          <span aria-hidden="true">{e.icon}</span>
          {e.name}
        </button>
      ))}
    </fieldset>
  );
}
