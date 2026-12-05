import { CheckIcon, Cog6ToothIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import type { ModelOptions, spaceTools } from "@turnpanel/api";

import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { useCan } from "../api/capabilities";
import { addJobEntry, useTool, useToolMutation } from "../api/hooks";
import { useSession } from "../auth/session";
import { newJobDraftKey, writeComposerDraft } from "../composer/drafts";
import {
  DEFAULT_FOLDER,
  FolderChip,
  FolderField,
  type FolderValue,
  workdirFor,
} from "../composer/FolderControl";
import { requestComposerFocus } from "../composer/focus";
import { useNewJobCommands } from "../composer/job-commands";
import { PermissionControl } from "../composer/PermissionControl";
import { Button } from "../design/button";
import { Callout, ErrorBlock, SettingsSkeleton } from "../design/kit";
import { HarnessSignInButton } from "../harnesses/HarnessLogin";
import { HarnessLogo } from "../harnesses/HarnessLogo";
import { accountWhere, type HarnessInfo, loginWords, needsSignIn } from "../harnesses/harness";
import { SignInFirst } from "../harnesses/SignInFirst";
import { HarnessModelPicker } from "../models/HarnessModelPicker";
import { ModelPicker } from "../models/ModelPicker";
import { GettingStarted } from "../onboarding/checklist";
import { useSpace } from "../spaces/SpaceLayout";
import { AddHarness } from "./AddHarness";
import { Composer, type ComposerSlots } from "./Composer";
import { rememberedNewJobChoice, usePublishNewJobChoice } from "./new-job-draft";

// Session-only state keyed by history entry: Back restores this draft without changing other new jobs.
const drafts = new Map<
  string,
  {
    harnessId: string | null;
    pickedModel: string | null | undefined;
    pickedOptions: ModelOptions | undefined;
    mode: string | null;
    folder: FolderValue;
  }
>();

export function forgetNewJobDrafts(): void {
  drafts.clear();
}

type DefaultHarnessModel = spaceTools.DefaultHarnessModel;

export { workdirFor };

/** One row, one height, whatever state a harness is in: the sign-in need is words under the name. */
const tileFace = (on: boolean, dim: boolean): string =>
  `flex h-full min-w-0 items-center gap-2 rounded-md border p-3 transition-[background-color,border-color,box-shadow] duration-[140ms] ${
    on
      ? "border-[color-mix(in_oklab,var(--color-accent)_48%,transparent)] bg-[linear-gradient(135deg,color-mix(in_oklab,var(--color-accent)_12%,var(--color-sheet)),color-mix(in_oklab,var(--color-sky)_7%,var(--color-sheet)))] shadow-[0_0_0_3px_color-mix(in_oklab,var(--color-accent)_10%,transparent)]"
      : "border-line bg-well/80 hover:bg-wash"
  } ${dim ? "text-ink-subtle" : "text-ink"}`;

const TILE_BUTTON =
  "flex min-w-0 flex-1 items-center gap-3 rounded-sm text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-sky/40 disabled:cursor-default pointer-coarse:min-h-11";

function HarnessTile({
  harness,
  on,
  blocked,
  personId,
  onPick,
}: {
  harness: HarnessInfo;
  on: boolean;
  blocked: boolean;
  personId: string;
  onPick: () => void;
}) {
  const subtitle = blocked
    ? "Sign in to use"
    : harness.capabilities.anyModel
      ? "Any model you've added"
      : "Its own models";
  return (
    <div className={tileFace(on, blocked)} title={loginWords(harness, personId)}>
      {/* biome-ignore lint/a11y/useSemanticElements: a tile that holds a mark and two lines of text is a radio drawn as a button */}
      <button type="button" role="radio" aria-checked={on} className={TILE_BUTTON} onClick={onPick}>
        <span
          className={`flex size-9 shrink-0 items-center justify-center rounded-sm border font-display text-h3 font-semibold ${
            on
              ? "border-[color-mix(in_oklab,var(--color-accent)_34%,transparent)] bg-[color-mix(in_oklab,var(--color-accent)_14%,var(--color-sheet))] text-accent-deep"
              : "border-line bg-sheet text-ink-muted"
          }`}
          aria-hidden="true"
        >
          <HarnessLogo id={harness.id} label={harness.label} className="size-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2 text-ui font-semibold">
            <span className="truncate">{harness.label}</span>
            {on ? <CheckIcon className="size-4 shrink-0 text-accent-deep" aria-hidden="true" /> : null}
          </span>
          <span className="block truncate text-micro text-ink-subtle">{subtitle}</span>
        </span>
      </button>
    </div>
  );
}

/**
 * The new job page (screens.md §4), laid out as v1's new chat screen: choose who does it (the harnesses
 * installed in this space), then the model, then the working folder, with the composer at the bottom, so
 * whatever is typed starts the job on the highlighted choice. The permission mode is the composer's shield,
 * which anyone who may start a job can change.
 */
export function NewJob() {
  const space = useSpace();
  const me = useSession().data;
  const navigate = useNavigate();
  const client = useQueryClient();
  const location = useLocation();
  const draftId = `${space.id}:${location.key}`;
  const saved = drafts.get(draftId);
  const can = useCan(space);
  const harnesses = useTool("harnesses.list", {}, { space: space.id });
  const start = useToolMutation("jobs.start", { space: space.id });
  const shares = useTool("files.list", { path: "/mnt" }, { space: space.id, retry: false });

  const [params, setParams] = useSearchParams();
  // A link may suggest what to ask (the getting-started checklist's "Build a tool"): it becomes the composer's draft
  // and leaves the address, so a reload keeps whatever was typed since. On arrival it is written before the composer
  // first reads it; arriving again on this same page (the checklist card lives here) remounts the composer to show it.
  const prompt = params.get("prompt");
  const [seeded] = useState(() => {
    if (prompt) writeComposerDraft(newJobDraftKey(space.id), { text: prompt, pastes: [] });
    return prompt;
  });
  const arrivedWith = useRef(seeded);
  const [composerRun, setComposerRun] = useState(0);
  useEffect(() => {
    if (prompt === null) return;
    if (arrivedWith.current === prompt) arrivedWith.current = null;
    else {
      writeComposerDraft(newJobDraftKey(space.id), { text: prompt, pastes: [] });
      setComposerRun((n) => n + 1);
    }
    requestComposerFocus();
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("prompt");
        return next;
      },
      { replace: true },
    );
  }, [prompt, setParams, space.id]);
  // Coming back to a draft left in the sidebar, the page starts from the harness and model it had then.
  const [remembered] = useState(() =>
    saved || params.get("harness") ? undefined : rememberedNewJobChoice(space.id),
  );
  // The Tools page's "Start a job" after a sign-in arrives with the harness chosen.
  const [harnessId, setHarnessId] = useState<string | null>(() =>
    saved ? saved.harnessId : (params.get("harness") ?? remembered?.harness ?? null),
  );
  // Undefined until the person picks: the space's default model while its default harness is chosen.
  const [pickedModel, setModel] = useState<string | null | undefined>(
    saved ? saved.pickedModel : remembered?.model,
  );
  const [pickedOptions, setModelOptions] = useState<ModelOptions | undefined>(saved?.pickedOptions);
  const settings = useTool("space.settings.get", {}, { space: space.id });
  const jobs = useTool("jobs.list", {}, { space: space.id });
  const installedIds = new Set((harnesses.data?.items ?? []).filter((h) => h.installed).map((h) => h.id));
  // Where this person's last job here started, while its harness is still installed; else the space's default.
  const last = (jobs.data?.items ?? [])
    .filter((j) => j.ownerId === me?.id && installedIds.has(j.harness))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const byDefault: DefaultHarnessModel = last
    ? {
        harness: last.harness,
        model: last.model,
        ...(last.modelOptions ? { modelOptions: last.modelOptions } : {}),
      }
    : (settings.data?.defaultHarnessModel ?? { harness: "pi", model: null });
  const [mode, setMode] = useState<string | null>(saved?.mode ?? null);
  const [folder, setFolder] = useState<FolderValue>(saved?.folder ?? DEFAULT_FOLDER);
  useEffect(() => {
    drafts.set(draftId, { harnessId, pickedModel, pickedOptions, mode, folder });
  }, [draftId, harnessId, pickedModel, pickedOptions, mode, folder]);

  const installed = (harnesses.data?.items ?? []).filter((h) => h.installed);
  const chosen: HarnessInfo | undefined =
    installed.find((h) => h.id === harnessId) ??
    installed.find((h) => h.id === byDefault.harness) ??
    installed.find((h) => h.id === "pi") ??
    installed[0];
  const onDefault = chosen?.id === byDefault.harness;
  const model = pickedModel !== undefined ? pickedModel : onDefault ? byDefault.model : null;
  const modelOptions =
    pickedOptions ?? (onDefault && pickedModel === undefined ? byDefault.modelOptions : undefined) ?? {};
  usePublishNewJobChoice(space.id, chosen ? { harness: chosen.id, model } : null);
  const personId = me?.id ?? "";
  const blocked = chosen ? needsSignIn(chosen, personId) : false;
  // Anyone who may start a job chooses the mode it starts in (harnesses.md section 7).
  const mayChangeMode = can("jobs.start");
  // The last job's mode carries over on its harness, while it is still one of that harness's modes.
  const rememberedMode =
    mayChangeMode &&
    last &&
    chosen?.id === last.harness &&
    chosen.permissionModes.some((m) => m.id === last.permissionMode)
      ? last.permissionMode
      : null;
  const startMode = mode ?? rememberedMode;
  const shownMode = startMode ?? chosen?.permissionMode ?? "";
  const mounts = (shares.data?.entries ?? []).filter((e) => e.kind === "dir").map((e) => e.path);

  /** pi takes TurnPanel's models; every other harness lists its own (harnesses.md section 3, Models). */
  const modelPicker = (h: HarnessInfo, presentation: "chip" | "row" | "tiles") =>
    h.capabilities.anyModel ? (
      <ModelPicker
        presentation={presentation}
        value={model}
        onChange={setModel}
        spaceId={space.id}
        defaultLabel="Choose model"
      />
    ) : (
      <HarnessModelPicker
        presentation={presentation}
        spaceId={space.id}
        harness={h}
        value={model}
        options={modelOptions}
        onChange={(id, options) => {
          setModel(id);
          setModelOptions(options);
        }}
      />
    );

  const permissionControl = (
    h: HarnessInfo,
    presentation: "icon" | "field" | "tiles",
    side?: "top" | "bottom",
  ) => (
    <PermissionControl
      {...(side ? { side } : {})}
      modes={h.permissionModes}
      value={shownMode}
      presentation={presentation}
      onChange={mayChangeMode ? setMode : undefined}
      confirmScope={`space:${space.id}`}
      locked={mayChangeMode ? undefined : "Set by this space's admins."}
    />
  );

  const slots: ComposerSlots = chosen
    ? {
        model: (presentation) => modelPicker(chosen, presentation),
        permission: (presentation) => permissionControl(chosen, presentation),
        folder: (presentation) => (
          <FolderChip value={folder} mounts={mounts} onChange={setFolder} presentation={presentation} />
        ),
      }
    : {};

  const capabilities = {
    steering: chosen?.capabilities.steering ?? false,
    compaction: false,
    modelSwitch: false,
    images: chosen?.capabilities.images ?? true,
    nativeSkills: chosen?.capabilities.nativeSkills ?? false,
  };

  // The "/" menu: the commands the chosen harness last reported for you here, and TurnPanel's (harnesses.md section 10).
  const commands = useNewJobCommands({
    space,
    harness: chosen?.id,
    workdir: workdirFor(folder.base, folder.sub),
  });

  // A harness that needs a sign-in shows its sign-in instead of the composer, so only a missing harness is left.
  const disabledReason = !chosen ? "Install a harness in this space first." : undefined;

  return (
    <div className="flex min-h-full flex-col">
      <h1 className="sr-only">New job in {space.name}</h1>
      <div className="flex-1">
        <div className="composer-fade-in mx-auto flex w-full max-w-[40rem] flex-col gap-6 px-4 py-6 motion-reduce:animate-none md:px-6">
          <GettingStarted space={space} />
          <header className="flex flex-col gap-1">
            <h2 className="font-display text-h3 font-semibold text-ink">Who should do this job?</h2>
            <p className="text-ui text-ink-muted">
              Pick one, or just start typing. This is the default.
              {can("harnesses.install") ? (
                <>
                  {" "}
                  <Link
                    className="font-medium text-sky underline underline-offset-2 hover:text-accent-deep"
                    to={`/spaces/${space.id}/settings/tools`}
                  >
                    Install more
                  </Link>
                </>
              ) : null}
            </p>
          </header>

          {harnesses.isPending ? (
            <SettingsSkeleton label="Loading harnesses" rows={2} />
          ) : harnesses.isError ? (
            <ErrorBlock error={harnesses.error} onRetry={() => void harnesses.refetch()} />
          ) : installed.length === 0 ? (
            <div className="flex flex-col gap-2">
              <Callout tone="warning">
                No harness is installed in this space yet.{" "}
                {can("harnesses.install") ? (
                  <Link className="font-medium underline" to={`/spaces/${space.id}/settings/tools`}>
                    Install one
                  </Link>
                ) : (
                  "A space admin can install one."
                )}
              </Callout>
              <AddHarness />
            </div>
          ) : (
            <div
              role="radiogroup"
              aria-label="Who should do this job?"
              className="grid auto-rows-fr grid-cols-1 gap-2 min-[420px]:grid-cols-2 sm:grid-cols-3"
            >
              {installed.map((h) => (
                <HarnessTile
                  key={h.id}
                  harness={h}
                  on={h.id === chosen?.id}
                  blocked={needsSignIn(h, personId)}
                  personId={personId}
                  onPick={() => {
                    setHarnessId(h.id);
                    setMode(null);
                    // The default harness starts on the space's default model, another on its own.
                    setModel(undefined);
                    setModelOptions(undefined);
                  }}
                />
              ))}
              <AddHarness />
            </div>
          )}

          {chosen && !blocked ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-ui font-semibold text-ink-subtle">Model</p>
                {can("providers.set") ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => navigate("/settings/models?tab=providers")}
                  >
                    <Cog6ToothIcon className="size-3.5" aria-hidden="true" />
                    <span>Custom models</span>
                  </Button>
                ) : null}
              </div>
              {modelPicker(chosen, "tiles")}
            </div>
          ) : null}

          {chosen && !blocked ? (
            <div className="flex flex-col gap-2">
              <p className="text-ui font-semibold text-ink-subtle">Permissions</p>
              {permissionControl(chosen, "tiles")}
            </div>
          ) : null}

          {/* Signed out, signing in is the one thing to do: the model, permissions, folder and composer come after. */}
          {chosen && blocked ? (
            <SignInFirst
              harnessLabel={chosen.label}
              where={accountWhere(chosen)}
              action={
                <HarnessSignInButton
                  variant="primary"
                  label={`Sign in to ${chosen.label}`}
                  spaceId={space.id}
                  spaceName={space.name}
                  harness={chosen}
                />
              }
            />
          ) : null}

          {blocked ? null : (
            <div className="flex flex-col gap-2">
              <p className="text-ui font-semibold text-ink-subtle">Working folder</p>
              <FolderField
                value={folder}
                mounts={mounts}
                onChange={setFolder}
                note={
                  space.kind === "super"
                    ? "Jobs here run on this computer. /work is TurnPanel's own folder on it."
                    : space.kind === "local"
                      ? "Jobs here run on this computer, not in a sandbox. /work is this space's own folder on it."
                      : "Jobs in this space work here and ask before reaching outside it."
                }
              />
            </div>
          )}
        </div>
      </div>

      {blocked ? null : (
        <div className="sticky bottom-0 z-10 bg-sheet">
          <Composer
            key={composerRun}
            spaceId={space.id}
            harnessLabel={chosen?.label ?? "a harness"}
            capabilities={capabilities}
            turnActive={false}
            archived={false}
            canAct={can("jobs.start")}
            draftKey={newJobDraftKey(space.id)}
            preserveAttachments
            slots={slots}
            placeholder="What would you like to do?"
            sendLabel="Start job"
            harnessCommands={commands.harnessCommands}
            commandsKnown={commands.known}
            turnpanelCommands={commands.turnpanel}
            disabledReason={disabledReason}
            onStop={async () => undefined}
            onSend={async (message) => {
              if (!chosen) throw new Error("Install a harness in this space first.");
              const job = await start.mutateAsync({
                message: { text: message.text, attachments: message.attachments },
                harness: chosen.id,
                ...(model && (chosen.capabilities.anyModel || model !== "default") ? { model } : {}),
                ...(!chosen.capabilities.anyModel && Object.keys(modelOptions).length > 0
                  ? { modelOptions }
                  : {}),
                workdir: workdirFor(folder.base, folder.sub),
                ...(mayChangeMode && startMode && startMode !== chosen.permissionMode
                  ? { permissionMode: startMode }
                  : {}),
              });
              drafts.delete(draftId);
              addJobEntry(client, space.id, job);
              navigate(`/spaces/${space.id}/jobs/${job.id}`);
              return { delivered: "turn" as const };
            }}
          />
        </div>
      )}
    </div>
  );
}
