import {
  CheckIcon,
  Cog6ToothIcon,
  CpuChipIcon,
  FolderOpenIcon,
  ShieldCheckIcon,
  ShieldExclamationIcon,
} from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import type { ModelOptions, spaceTools } from "@turnpanel/api";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { useCan } from "../api/capabilities";
import { addJobEntry, useTool, useToolMutation } from "../api/hooks";
import { useSession } from "../auth/session";
import { newJobDraftKey, writeComposerDraft } from "../composer/drafts";
import { DEFAULT_FOLDER, FolderField, type FolderValue, workdirFor } from "../composer/FolderControl";
import { requestComposerFocus } from "../composer/focus";
import { useNewJobCommands } from "../composer/job-commands";
import { PermissionControl } from "../composer/PermissionControl";
import { Button } from "../design/button";
import { Callout, ErrorBlock, SettingsSkeleton } from "../design/kit";
import { HarnessSignInButton } from "../harnesses/HarnessLogin";
import { HarnessLogo } from "../harnesses/HarnessLogo";
import { accountWhere, type HarnessInfo, loginWords, needsSignIn } from "../harnesses/harness";
import { SignInFirst } from "../harnesses/SignInFirst";
import { providerSettingsHref, usableModel } from "../models/availability";
import { HarnessModelPicker, harnessModelLabel } from "../models/HarnessModelPicker";
import { ModelPicker } from "../models/ModelPicker";
import { GettingStarted } from "../onboarding/checklist";
import { hostBannerWords, onHost } from "../spaces/HostMarker";
import { useSpace } from "../spaces/SpaceLayout";
import { AddHarness } from "./AddHarness";
import { Composer } from "./Composer";
import { JobOrbit } from "./JobOrbit";
import { type LaunchMenu, LaunchPicker } from "./LaunchPicker";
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
  return (
    // biome-ignore lint/a11y/useSemanticElements: a harness choice is drawn as a button with a logo and status
    <button
      type="button"
      role="radio"
      aria-checked={on}
      title={loginWords(harness, personId)}
      className={`flex min-h-12 min-w-0 items-center gap-2 rounded-sm border px-2.5 py-1.5 text-left text-ui font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/40 pointer-coarse:min-h-11 ${
        on ? "border-accent/35 bg-accent/10 text-ink" : "border-line bg-well/45 text-ink-muted hover:bg-wash"
      }`}
      onClick={onPick}
    >
      <HarnessLogo id={harness.id} label={harness.label} className="size-4 shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="block truncate">{harness.label}</span>
        {blocked ? <span className="block text-micro text-ink-subtle">Sign in to use</span> : null}
      </span>
      {on ? <CheckIcon className="size-3.5 shrink-0 text-accent-deep" aria-hidden="true" /> : null}
    </button>
  );
}

/**
 * The new job page (screens.md §4): a composer with compact launch controls for the harness, model and
 * options, permissions, and working folder.
 */
export function NewJob() {
  const space = useSpace();
  const me = useSession().data;
  const navigate = useNavigate();
  const client = useQueryClient();
  const location = useLocation();
  const providerSettings = providerSettingsHref(space.id);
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
  const configured = settings.data?.defaultHarnessModel;
  const byDefault: DefaultHarnessModel = last
    ? {
        harness: last.harness,
        model: last.model,
        ...(last.modelOptions ? { modelOptions: last.modelOptions } : {}),
      }
    : (configured ?? { harness: "pi", model: null });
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
  const requestedModel = pickedModel !== undefined ? pickedModel : onDefault ? byDefault.model : null;
  const modelOptions =
    pickedOptions ?? (onDefault && pickedModel === undefined ? byDefault.modelOptions : undefined) ?? {};

  const personId = me?.id ?? "";
  const blocked = chosen ? needsSignIn(chosen, personId) : false;
  // Anyone who may start a job chooses the mode it starts in (harnesses.md section 7).
  const canStart = can("jobs.start");
  const mayChangeMode = canStart;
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
  const activePermission = chosen?.permissionModes.find((m) => m.id === shownMode);
  const highRiskMode = activePermission?.risk === "high";
  const mounts = (shares.data?.entries ?? []).filter((e) => e.kind === "dir").map((e) => e.path);
  const activePath = workdirFor(folder.base, folder.sub);
  const [menu, setMenu] = useState<LaunchMenu>(null);
  const picker = { menu, change: setMenu };
  const harnessModels = useTool(
    "harnesses.models",
    { harness: chosen?.id ?? "" },
    {
      space: space.id,
      enabled: !!chosen && !blocked && !chosen.capabilities.anyModel,
      staleTime: 60000,
    },
  ).data;
  const providerQuery = useTool(
    "models.list",
    { spaceId: space.id, capabilities: [] },
    {
      enabled: !!chosen?.capabilities.anyModel && !blocked,
      staleTime: 60000,
    },
  );
  const providerModels = providerQuery.data;
  const available = providerModels?.items.filter(usableModel) ?? [];
  const usesProvider = !!chosen?.capabilities.anyModel;
  // Never silently switch destinations. A single choice is shown before the person sends.
  const model =
    usesProvider && !requestedModel && available.length === 1 ? (available[0]?.id ?? null) : requestedModel;
  usePublishNewJobChoice(space.id, chosen ? { harness: chosen.id, model } : null);
  const needsModel = usesProvider && !available.some((m) => m.id === model);
  const [accepted, accept] = useState("");
  const scope = JSON.stringify([space.id, me?.id, space.homeNodeName]);
  const needsConsent = onHost(space) && accepted !== scope;
  const modelLabel = chosen?.capabilities.anyModel
    ? (providerModels?.items.find((m) => m.id === model)?.name ?? model ?? "Choose model")
    : harnessModelLabel(harnessModels?.items ?? [], model ?? harnessModels?.defaultModel ?? null);
  const Shield = highRiskMode ? ShieldExclamationIcon : ShieldCheckIcon;

  /** pi takes TurnPanel's models; every other harness lists its own (harnesses.md section 3, Models). */
  const modelPicker = (h: HarnessInfo) =>
    h.capabilities.anyModel ? (
      <ModelPicker
        presentation="tiles"
        value={model}
        onChange={(id) => {
          setModel(id);
          setMenu(null);
        }}
        spaceId={space.id}
        allowDefault={false}
        spaceDefaultId={configured?.harness === h.id ? configured.model : null}
      />
    ) : (
      <HarnessModelPicker
        segmentedEffort
        presentation="tiles"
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

  const permissionControl = (h: HarnessInfo) => (
    <PermissionControl
      modes={h.permissionModes}
      value={shownMode}
      presentation="tiles"
      onChange={
        mayChangeMode
          ? (next) => {
              setMode(next);
              setMenu(null);
            }
          : undefined
      }
      confirmScope={`space:${space.id}`}
      locked={mayChangeMode ? undefined : "Set by this space's admins."}
    />
  );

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
    workdir: activePath,
  });

  // A harness that needs a sign-in shows its sign-in instead of the composer, so only a missing harness is left.
  const disabledReason = !chosen
    ? "Install a harness in this space first."
    : needsModel
      ? "Choose an available model first."
      : needsConsent
        ? "Confirm computer access first."
        : undefined;

  return (
    <div className="@container/launch flex min-h-full flex-col px-3 py-4 sm:px-6">
      <GettingStarted space={space} />
      <div className="mx-auto my-auto flex w-full max-w-[46rem] flex-col items-center pb-[clamp(1rem,13vh,9rem)] [@media(max-height:540px)]:pb-0">
        <div className="w-full [@media(max-height:540px)]:hidden">
          <JobOrbit />
        </div>
        <header className="mb-6 flex max-w-full flex-col items-center gap-1 text-center">
          <h1 className="font-display text-[clamp(1.875rem,5cqw,2.5rem)] font-semibold leading-tight tracking-[-0.035em] text-ink">
            New job
          </h1>
          <span className="max-w-full truncate text-body text-ink-muted">in {space.name}</span>
        </header>
        {!canStart && me && (
          <p role="status" className="mb-3 text-ui text-ink-muted">
            Ask a space administrator for permission to start jobs.
          </p>
        )}
        {chosen && !blocked && (
          <div className="flex w-full flex-col gap-2 text-ui text-ink-muted">
            {needsModel && (
              <div role="status" className="mb-2 rounded-md border border-line bg-sheet p-3">
                {providerQuery.isPending ? (
                  "Checking models…"
                ) : providerQuery.isError ? (
                  <>
                    Could not check models.{" "}
                    <Button onClick={() => void providerQuery.refetch()}>Try again</Button>
                  </>
                ) : available.length ? (
                  "Choose an available model below before starting."
                ) : (
                  <>
                    Pi needs a model for this space.{" "}
                    {can("providers.set") ? (
                      <Link className="link" to={providerSettings}>
                        Connect a model
                      </Link>
                    ) : (
                      "Ask an administrator to connect a model or choose another agent."
                    )}
                  </>
                )}
              </div>
            )}
            {canStart && onHost(space) && (
              <label className="mb-2 flex cursor-pointer items-start gap-2 rounded-md border border-line bg-sheet p-3">
                <input
                  className="mt-0.5 size-4 shrink-0"
                  type="checkbox"
                  checked={!needsConsent}
                  onChange={(e) => accept(e.target.checked ? scope : "")}
                />
                <span>
                  I understand that {hostBannerWords(space)} Permission prompts do not isolate this job.
                </span>
              </label>
            )}
          </div>
        )}
        <div className="relative w-full rounded-[1.875rem] border border-line bg-well/60 p-2 transition-colors focus-within:border-sky/70 focus-within:bg-well">
          {chosen && blocked ? (
            <div className="p-5">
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
            </div>
          ) : (
            <Composer
              key={composerRun}
              variant="inline"
              spaceId={space.id}
              harnessLabel={chosen?.label ?? "a harness"}
              capabilities={capabilities}
              turnActive={false}
              archived={false}
              canAct={canStart}
              draftKey={newJobDraftKey(space.id)}
              preserveAttachments
              placeholder="What would you like to do?"
              sendLabel="Start job"
              harnessCommands={commands.harnessCommands}
              commandsKnown={commands.known}
              turnpanelCommands={commands.turnpanel}
              disabledReason={disabledReason}
              onStop={async () => undefined}
              onSend={async (message) => {
                if (!canStart) throw new Error("You need permission to start jobs.");
                if (disabledReason) throw new Error(disabledReason);
                if (!chosen) throw new Error("Install a harness in this space first.");
                const job = await start.mutateAsync({
                  message: { text: message.text, attachments: message.attachments },
                  harness: chosen.id,
                  ...(model && (chosen.capabilities.anyModel || model !== "default") ? { model } : {}),
                  ...(!chosen.capabilities.anyModel && Object.keys(modelOptions).length > 0
                    ? { modelOptions }
                    : {}),
                  workdir: activePath,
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
          )}
        </div>
        <fieldset
          aria-label="Job settings"
          className="mt-3 flex w-full flex-wrap items-center justify-center gap-1 @max-[32rem]/launch:grid @max-[32rem]/launch:grid-cols-2"
        >
          {harnesses.isPending ? (
            <SettingsSkeleton label="Loading harnesses" rows={2} />
          ) : harnesses.isError ? (
            <ErrorBlock error={harnesses.error} onRetry={() => void harnesses.refetch()} />
          ) : installed.length === 0 ? (
            <div className="col-span-full flex flex-col gap-2">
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
            <LaunchPicker
              {...picker}
              label="Harness"
              value={chosen?.label ?? "Harness"}
              icon={
                chosen ? (
                  <HarnessLogo id={chosen.id} label={chosen.label} className="size-4 shrink-0" />
                ) : null
              }
            >
              <div
                role="radiogroup"
                aria-label="Who should do this job?"
                className="grid grid-cols-[repeat(auto-fit,minmax(min(12rem,100%),1fr))] gap-1.5"
              >
                {installed.map((h) => (
                  <HarnessTile
                    key={h.id}
                    harness={h}
                    on={h.id === chosen?.id}
                    blocked={needsSignIn(h, personId)}
                    personId={personId}
                    onPick={() => {
                      setMenu(null);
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
            </LaunchPicker>
          )}

          {chosen && !blocked ? (
            <LaunchPicker
              {...picker}
              label="Model"
              value={modelLabel}
              icon={<CpuChipIcon className="size-4 shrink-0" aria-hidden="true" />}
              aside={
                can("providers.set") ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-ink-muted"
                    onClick={() => navigate(providerSettings)}
                  >
                    <Cog6ToothIcon className="size-3.5" aria-hidden="true" />
                    <span>Custom models</span>
                  </Button>
                ) : null
              }
            >
              {modelPicker(chosen)}
            </LaunchPicker>
          ) : null}

          {chosen && !blocked ? (
            <LaunchPicker
              {...picker}
              label="Permissions"
              value={activePermission?.label ?? shownMode}
              icon={<Shield className="size-4 shrink-0" aria-hidden="true" />}
              warning={highRiskMode}
            >
              {permissionControl(chosen)}
            </LaunchPicker>
          ) : null}
          {chosen && !blocked ? (
            <LaunchPicker
              {...picker}
              label="Working folder"
              value={activePath}
              icon={<FolderOpenIcon aria-hidden="true" className="size-4 shrink-0" />}
            >
              <FolderField
                value={folder}
                mounts={mounts}
                onChange={(next) => {
                  setFolder(next);
                  setMenu(null);
                }}
                note={
                  space.kind === "super"
                    ? "Jobs here run on this computer. /work is TurnPanel's own folder on it."
                    : space.kind === "local"
                      ? "Jobs here run on this computer, not in a sandbox. /work is this space's own folder on it."
                      : "Jobs in this space work here and ask before reaching outside it."
                }
              />
            </LaunchPicker>
          ) : null}
        </fieldset>
      </div>
    </div>
  );
}
