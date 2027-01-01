import { CheckCircleIcon, PlusIcon } from "@heroicons/react/24/outline";
import type { DirectorStatus, Space } from "@turnpanel/api";
import { RadioGroup as RadixRadioGroup } from "radix-ui";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { useTool } from "../api/hooks";
import { useSession } from "../auth/session";
import { PermissionList, usePermissionChoice } from "../composer/PermissionControl";
import { Button } from "../design/button";
import { Callout, Outcome, PageSkeleton, SettingRow, SettingsList } from "../design/kit";
import { type ProgressStep, Rise, StepFooter, StepHeading, StepProgress } from "../design/onboarding";
import { StatusDot } from "../design/status-dot";
import { HarnessSignInButton } from "../harnesses/HarnessLogin";
import { HarnessLogo } from "../harnesses/HarnessLogo";
import { type HarnessInfo, myAccount, needsSignIn } from "../harnesses/harness";
import { harnessModelLabel, optionsFor } from "../models/HarnessModelPicker";
import { m, staggerGroup } from "../motion";
import { ToolCard } from "../settings/Tools";
import { Sheet } from "../shell/Sheet";
import {
  AnswerAfterSelect,
  Budget,
  DirectorModelPicker,
  DirectorNameField,
  HeartbeatSelect,
  minutesWords,
  useDirectorHarnesses,
} from "./DirectorControls";
import { useDirectorAction } from "./useDirector";

/**
 * Director's setup (director.md section 11): shown on `/director` until the person first turns Director on. Each
 * choice is saved as it is made with `director.settings.set`, so leaving halfway keeps it; the last step turns
 * Director on.
 */
const STEPS = [
  { id: "welcome", label: "Welcome" },
  { id: "name", label: "Name" },
  { id: "harnesses", label: "Harnesses" },
  { id: "agent", label: "Harness and model" },
  { id: "permissions", label: "Permissions" },
  { id: "schedule", label: "Waking and budget" },
  { id: "review", label: "Finish" },
] as const;
type StepId = (typeof STEPS)[number]["id"];

/** Flagship harnesses recommended for Director's multi-step coordination and mid-turn steering. */
const RECOMMENDED_HARNESSES = new Set(["claude-code", "codex"]);

/** Bigger frontier model families recommended for Director's planning, delegation and judgment. */
const BIG_MODEL_RE = /(?:^|[\s._/-])(astra|fable|sol|opus|neon)(?:$|[\s._/-])/i;
const SMALL_MODEL_RE = /(?:^|[\s._/-])(mini|nano|haiku|lite|spark|luna|terra)(?:$|[\s._/-])/i;

export function isDirectorRecommendedModel(id: string, label: string): boolean {
  if (id === "default") return false;
  const hay = `${id} ${label}`;
  return BIG_MODEL_RE.test(hay) && !SMALL_MODEL_RE.test(hay);
}

const fromStoredOptions = (o: Record<string, string>): Record<string, string | boolean> =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === "true" ? true : v === "false" ? false : v]));
const toStoredOptions = (o: Record<string, string | boolean>): Record<string, string> =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));

const rowSelect = "!bg-sheet sm:!w-56";

function harnessReady(h: HarnessInfo, personId: string | undefined): boolean {
  if (!h.installed || h.health?.state === "broken") return false;
  if (personId && h.logins && needsSignIn(h, personId)) return false;
  return true;
}

function harnessSignedOut(h: HarnessInfo, personId: string | undefined): boolean {
  return Boolean(h.installed && personId && h.logins && needsSignIn(h, personId));
}

export function DirectorSetup({ status }: { status: DirectorStatus }) {
  const [step, setStep] = useState<StepId>("welcome");
  const at = STEPS.findIndex((s) => s.id === step);
  const go = (offset: number) =>
    setStep(STEPS[Math.min(STEPS.length - 1, Math.max(0, at + offset))]?.id ?? step);
  const progress: ProgressStep[] = STEPS.map((s, i) => ({
    id: s.id,
    label: s.label,
    state: i < at ? "done" : i === at ? "current" : "todo",
  }));
  return (
    <Sheet label="Director">
      <div className="h-full overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[40rem] flex-col gap-6 px-4 py-8 sm:px-8 sm:py-12">
          <StepProgress steps={progress} />
          <m.div
            key={step}
            initial="hidden"
            animate="show"
            variants={staggerGroup}
            className="flex flex-col gap-6"
          >
            {step === "welcome" ? <Welcome on={status.enabled} next={() => go(1)} /> : null}
            {step !== "welcome" && status.spaceId ? (
              <InSpace status={status} spaceId={status.spaceId} step={step} go={go} goTo={setStep} />
            ) : step !== "welcome" ? (
              <>
                <Callout tone="warning">
                  Director's space isn't ready yet. Go back to prepare it before choosing settings.
                </Callout>
                <StepFooter onBack={() => setStep("welcome")} primary={null} />
              </>
            ) : null}
          </m.div>
        </div>
      </div>
    </Sheet>
  );
}

/** `on`: setup was run again from Settings while Director is on; it keeps running throughout. */
function Welcome({ on, next }: { on: boolean; next: () => void }) {
  const prepare = useDirectorAction("director.prepare");
  const enable = useDirectorAction("director.enable");
  return (
    <>
      <StepHeading
        hero
        title={on ? "Set up Director again" : "Meet Director"}
        intro={
          on
            ? "Go through Director's choices again. Your current settings are the starting point, and Director keeps running while you do."
            : "Your own agent for running this organization. It works with your admin access, in a space of its own on this computer."
        }
      />
      <Rise>
        <ul className="flex flex-col gap-2 text-body text-ink-muted">
          <Point>Organizes work into spaces, delegates it to jobs and checks the results.</Point>
          <Point>
            Asks you before anything that matters, like deleting things or changing who has access.
          </Point>
          <Point>Can answer your jobs' requests while you are away, and tells you why.</Point>
        </ul>
      </Rise>
      <Rise>
        <p className="text-ui text-ink-subtle">
          We'll install and sign in to a harness, pick Director's default model, and choose how much it asks.
          You can change any of these later in Settings.
        </p>
      </Rise>
      <Outcome error={prepare.error ?? enable.error} />
      <StepFooter
        primary={
          <Button
            variant="primary"
            disabled={prepare.isPending || enable.isPending}
            onClick={() => prepare.mutate({}, { onSuccess: next })}
          >
            {prepare.isPending ? "Preparing its space" : on ? "Start" : "Set up Director"}
          </Button>
        }
        onSkip={() => enable.mutate({})}
        skipLabel={on ? "Keep my settings" : enable.isPending ? "Turning on" : "Use the defaults"}
        skipNote={
          on
            ? "Leaves setup with Director's settings as they are."
            : "Turns Director on immediately with its built-in defaults, asking before commands and checking in every hour."
        }
      />
    </>
  );
}

function Point({ children }: { children: ReactNode }) {
  return (
    <li className="flex gap-2">
      <span aria-hidden="true" className="mt-2.5 size-1.5 shrink-0 rounded-full bg-splash" />
      <span>{children}</span>
    </li>
  );
}

function InSpace({
  status,
  spaceId,
  step,
  go,
  goTo,
}: {
  status: DirectorStatus;
  spaceId: string;
  step: StepId;
  go: (offset: number) => void;
  goTo: (step: StepId) => void;
}) {
  const me = useSession().data;
  const space = useTool("spaces.get", {}, { space: spaceId });
  const save = useDirectorAction("director.settings.set");
  const harnesses = useDirectorHarnesses(spaceId, step === "harnesses");
  if (!space.data || harnesses.isPending)
    return space.error ? <Outcome error={space.error} /> : <PageSkeleton label="Loading Director's space" />;
  const back = () => go(-1);
  const next = () => go(1);
  const allHarnesses = harnesses.data?.items ?? [];
  const current = harnesses.installed.find((h) => h.id === status.harness);
  const saveError = save.error ? <Outcome error={save.error} /> : null;

  switch (step) {
    case "name":
      return (
        <>
          <StepHeading
            title="What should it be called?"
            intro="Its name shows on its replies and is what it calls itself. Leave it as Director, or pick something of your own."
          />
          <Rise>
            <DirectorNameField status={status} save={save} submitLabel="Continue" onSaved={next} />
          </Rise>
          {saveError}
          <StepFooter onBack={back} primary={null} />
        </>
      );
    case "harnesses": {
      const recommended = allHarnesses.filter((h) => RECOMMENDED_HARNESSES.has(h.id));
      const others = allHarnesses.filter((h) => !RECOMMENDED_HARNESSES.has(h.id));
      const readyRecommended = recommended.filter((h) => harnessReady(h, me?.id));
      const installedRecommended = recommended.filter((h) => h.installed);
      const signedOut = harnesses.installed.filter((h) => harnessSignedOut(h, me?.id));

      const continueFromHarnesses = () => {
        // Smart default: if Director is still on built-in `pi` during first setup and a recommended
        // harness is installed and ready, preselect it before moving to the model picker.
        const preferred = readyRecommended[0] ?? installedRecommended[0];
        if (!status.enabled && status.harness === "pi" && preferred && preferred.id !== status.harness) {
          save.mutate(
            { harness: preferred.id, model: null, modelOptions: {}, permissionMode: null },
            { onSuccess: next, onError: next },
          );
          return;
        }
        next();
      };

      return (
        <>
          <StepHeading
            title="Install harnesses"
            intro="A harness is the agent runtime Director thinks and acts with. Install one below and sign in before picking your default model."
          />

          <Rise>
            {readyRecommended.length > 0 ? (
              <div className="flex items-center gap-2 rounded-md bg-well px-3.5 py-2.5 text-ui text-ink">
                <CheckCircleIcon aria-hidden="true" className="size-4.5 shrink-0 text-accent-deep" />
                <span>
                  {readyRecommended.map((h) => h.label).join(" and ")}{" "}
                  {readyRecommended.length === 1 ? "is" : "are"} ready for Director.
                </span>
              </div>
            ) : signedOut.length > 0 ? (
              <Callout tone="warning">
                Sign in to {signedOut.map((h) => h.label).join(" or ")} below so Director can start turns
                right away.
              </Callout>
            ) : recommended.length > 0 && installedRecommended.length === 0 ? (
              <Callout tone="info">
                Claude Code and Codex are recommended for Director: they handle multi-step planning, steering,
                and delegation best. Install one below, or continue with built-in Pi using your own model
                providers.
              </Callout>
            ) : null}
          </Rise>

          {recommended.length > 0 ? (
            <Rise>
              <section aria-label="Recommended harnesses" className="flex flex-col gap-2">
                <h2 className="text-micro font-semibold text-ink-subtle">Recommended for Director</h2>
                <ul className="grid gap-3">
                  {recommended.map((h) => (
                    <ToolCard key={h.id} h={h} spaceId={spaceId} space={space.data as Space} />
                  ))}
                </ul>
              </section>
            </Rise>
          ) : null}

          {others.length > 0 ? (
            <Rise>
              <section aria-label="Other harnesses" className="flex flex-col gap-2">
                {recommended.length > 0 ? (
                  <h2 className="text-micro font-semibold text-ink-subtle">Built-in and other harnesses</h2>
                ) : null}
                <ul className="grid gap-3">
                  {others.map((h) => (
                    <ToolCard key={h.id} h={h} spaceId={spaceId} space={space.data as Space} />
                  ))}
                </ul>
              </section>
            </Rise>
          ) : null}

          {saveError}
          <StepFooter
            onBack={back}
            primary={
              <Button
                variant="primary"
                disabled={harnesses.installed.length === 0 || save.isPending}
                onClick={continueFromHarnesses}
              >
                Continue
              </Button>
            }
          />
        </>
      );
    }
    case "agent": {
      const selectedSignedOut = current ? harnessSignedOut(current, me?.id) : false;
      const selectedBroken = current?.health?.state === "broken";
      const uninstalledRecommended = allHarnesses.filter(
        (h) => RECOMMENDED_HARNESSES.has(h.id) && !h.installed,
      );

      return (
        <>
          <StepHeading
            title="Choose its harness and model"
            intro="Pick the harness and default model Director uses for planning, coordinating spaces and replying to you."
          />

          <Rise>
            <section aria-label="Default harness" className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-micro font-semibold text-ink-subtle">Default harness</h2>
                {uninstalledRecommended.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => goTo("harnesses")}
                    className="inline-flex items-center gap-1 rounded-sm px-2 py-1 text-micro font-medium text-ink-muted hover:bg-wash hover:text-ink"
                  >
                    <PlusIcon aria-hidden="true" className="size-3.5" />
                    Install another harness
                  </button>
                ) : null}
              </div>

              <RadixRadioGroup.Root
                aria-label="Default harness"
                value={status.harness}
                disabled={save.isPending}
                onValueChange={(harnessId) => {
                  if (harnessId === status.harness) return;
                  save.mutate({
                    harness: harnessId,
                    model: null,
                    modelOptions: {},
                    permissionMode: null,
                  });
                }}
                className="grid gap-2"
              >
                {harnesses.installed.map((h) => {
                  const selected = h.id === status.harness;
                  const signedOut = harnessSignedOut(h, me?.id);
                  const broken = h.health?.state === "broken";
                  const account = me && h.logins ? myAccount(h, me.id) : null;
                  const isRec = RECOMMENDED_HARNESSES.has(h.id);
                  const dotLook = broken ? "failed" : signedOut ? "attention" : "ok";
                  const statusLabel = broken
                    ? "Broken"
                    : signedOut
                      ? "Needs sign-in"
                      : account
                        ? `Signed in · ${account}`
                        : h.builtIn
                          ? "Built in · Uses organization models"
                          : "Ready";

                  return (
                    <RadixRadioGroup.Item
                      key={h.id}
                      value={h.id}
                      className={`flex items-center gap-3 rounded-md p-3 text-left transition-colors duration-[140ms] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/50 ${
                        selected ? "bg-well ring-1 ring-inset ring-splash" : "bg-well/70 hover:bg-wash"
                      }`}
                    >
                      <span className="flex size-9 shrink-0 items-center justify-center rounded-sm bg-sheet text-ink">
                        <HarnessLogo id={h.id} label={h.label} className="size-5" />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex items-center gap-2">
                          <span className="truncate text-ui font-semibold text-ink">{h.label}</span>
                          {isRec ? (
                            <span className="rounded-full bg-accent/14 px-2 py-0.5 text-micro font-medium text-accent-deep">
                              Recommended
                            </span>
                          ) : null}
                        </span>
                        <span className="flex items-center gap-1.5 truncate text-micro text-ink-muted">
                          <StatusDot look={dotLook} small />
                          <span className="truncate">{statusLabel}</span>
                        </span>
                      </span>
                      <span
                        aria-hidden="true"
                        className={`flex size-5 shrink-0 items-center justify-center rounded-full border ${
                          selected ? "border-splash bg-splash" : "border-line"
                        }`}
                      >
                        {selected ? <span className="size-2 rounded-full bg-sheet" /> : null}
                      </span>
                    </RadixRadioGroup.Item>
                  );
                })}
              </RadixRadioGroup.Root>
            </section>
          </Rise>

          {current && selectedSignedOut ? (
            <Rise>
              <Callout tone="warning">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="min-w-0 flex-1">
                    {current.label} needs sign-in before Director can run turns or list its models.
                  </span>
                  <HarnessSignInButton
                    spaceId={spaceId}
                    spaceName={space.data.name}
                    harness={current}
                    size="sm"
                    variant="primary"
                  />
                </div>
              </Callout>
            </Rise>
          ) : current && selectedBroken ? (
            <Rise>
              <Callout tone="danger">
                {current.label} looks broken. Go back to reinstall it or pick another harness.
              </Callout>
            </Rise>
          ) : null}

          <Rise>
            <RecommendedModelsSection status={status} spaceId={spaceId} harness={current} save={save} />
          </Rise>

          <Rise>
            <SettingsList label="Default model">
              <SettingRow
                label="Default model"
                hint="Bigger models like Astra 6.2, Fable, Sol, Opus and Neon handle orchestration best."
                align="top"
              >
                <div className="w-full sm:w-64">
                  <DirectorModelPicker status={status} save={save} />
                </div>
              </SettingRow>
            </SettingsList>
          </Rise>

          {current?.capabilities.anyModel ? (
            <Rise>
              <p className="text-micro text-ink-subtle">
                {current.label} uses models configured for this organization.{" "}
                <Link to="/settings/models" className="link">
                  Manage providers and models
                </Link>
              </p>
            </Rise>
          ) : null}

          {saveError}
          <StepFooter
            onBack={back}
            primary={
              <Button
                variant="primary"
                disabled={save.isPending || !current || selectedBroken}
                onClick={next}
              >
                Continue
              </Button>
            }
          />
        </>
      );
    }
    case "permissions":
      return (
        <Permissions status={status} spaceId={spaceId} save={save} back={back} next={next}>
          {current ? null : <Callout tone="warning">Go back and choose an installed harness first.</Callout>}
        </Permissions>
      );
    case "schedule":
      return (
        <>
          <StepHeading
            title="How often should it check in?"
            intro="Director wakes when something needs it: a notification for you, or a change in a job it started. It can also look around on a schedule while its work is running."
          />
          <Rise>
            <SettingsList label="Waking">
              <SettingRow label="Heartbeat" hint="How often Director wakes by itself to look around.">
                <HeartbeatSelect status={status} save={save} className={rowSelect} />
              </SettingRow>
            </SettingsList>
          </Rise>
          <Rise>
            <Budget status={status} save={save} />
          </Rise>
          <Rise>
            <p className="text-micro text-ink-subtle">
              Director pauses when the month's estimated cost, its jobs included, reaches the budget.
            </p>
          </Rise>
          {saveError}
          <StepFooter
            onBack={back}
            primary={
              <Button variant="primary" disabled={save.isPending} onClick={next}>
                Continue
              </Button>
            }
          />
        </>
      );
    case "review":
      return (
        <Review
          status={status}
          spaceName={space.data.name}
          harnessLabel={current?.label ?? status.harness}
          back={back}
        />
      );
    default:
      return null;
  }
}

function RecommendedModelsSection({
  status,
  spaceId,
  harness,
  save,
}: {
  status: DirectorStatus;
  spaceId: string;
  harness: HarnessInfo | undefined;
  save: ReturnType<typeof useDirectorAction<"director.settings.set">>;
}) {
  const anyModel = Boolean(harness?.capabilities.anyModel);
  const harnessModels = useTool(
    "harnesses.models",
    { harness: harness?.id ?? "" },
    { space: spaceId, enabled: Boolean(harness && !anyModel), staleTime: 60_000 },
  );
  const providerModels = useTool(
    "models.list",
    { spaceId },
    { enabled: Boolean(harness && anyModel), staleTime: 60_000, retry: false },
  );

  if (!harness) return null;

  const candidates = anyModel
    ? (providerModels.data?.items ?? [])
        .filter((m) => isDirectorRecommendedModel(m.id, m.name))
        .slice(0, 4)
        .map((m) => ({
          id: m.id,
          label: m.name,
          onPick: () => save.mutate({ model: m.id, modelOptions: {} }),
        }))
    : (harnessModels.data?.items ?? [])
        .filter((m) => isDirectorRecommendedModel(m.id, m.label))
        .slice(0, 4)
        .map((m) => ({
          id: m.id,
          label: m.label,
          onPick: () =>
            save.mutate({
              model: m.id,
              modelOptions: toStoredOptions(optionsFor(m, fromStoredOptions(status.modelOptions))),
            }),
        }));

  if (candidates.length === 0) return null;

  const currentLabel = anyModel
    ? (providerModels.data?.items.find((m) => m.id === status.model)?.name ?? status.model ?? "")
    : harnessModelLabel(harnessModels.data?.items ?? [], status.model);
  const pickedSmall = Boolean(
    status.model &&
      !isDirectorRecommendedModel(status.model, currentLabel) &&
      SMALL_MODEL_RE.test(`${status.model} ${currentLabel}`),
  );

  return (
    <section aria-label="Recommended models for Director" className="flex flex-col gap-2">
      <div className="flex flex-col gap-0.5">
        <h2 className="text-micro font-semibold text-ink-subtle">Recommended models for Director</h2>
        <p className="text-micro text-ink-muted">
          Bigger models handle multi-space planning, delegation and approvals most reliably.
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {candidates.map((model) => {
          const selected = status.model === model.id;
          return (
            <button
              key={model.id}
              type="button"
              aria-pressed={selected}
              disabled={save.isPending}
              onClick={model.onPick}
              className={`inline-flex h-9 items-center gap-2 rounded-sm px-3 text-ui font-medium transition-colors duration-[140ms] ${
                selected
                  ? "bg-well text-ink ring-1 ring-inset ring-splash"
                  : "bg-well/70 text-ink-muted hover:bg-wash hover:text-ink"
              }`}
            >
              <span>{model.label}</span>
              {selected ? (
                <CheckCircleIcon aria-hidden="true" className="size-4 shrink-0 text-accent-deep" />
              ) : null}
            </button>
          );
        })}
      </div>
      {pickedSmall ? (
        <p className="text-micro text-warning-ink">
          {currentLabel} is a smaller model. Consider picking one of the larger models above for Director.
        </p>
      ) : null}
    </section>
  );
}

function Permissions({
  status,
  spaceId,
  save,
  back,
  next,
  children,
}: {
  status: DirectorStatus;
  spaceId: string;
  save: ReturnType<typeof useDirectorAction<"director.settings.set">>;
  back: () => void;
  next: () => void;
  children?: ReactNode;
}) {
  const { installed } = useDirectorHarnesses(spaceId);
  const harness = installed.find((h) => h.id === status.harness);
  const value = status.permissionMode ?? harness?.permissionMode ?? "";
  const { choose, ui } = usePermissionChoice({
    value,
    onChange: (permissionMode) => save.mutate({ permissionMode }),
    confirmScope: `space:${spaceId}`,
  });
  return (
    <>
      <StepHeading
        title="How much should Director ask?"
        intro={`For shell commands and file edits on this computer, ${harness?.label ?? "its harness"} can ask you first or go ahead.`}
      />
      {children}
      {harness && harness.permissionModes.length > 0 ? (
        <Rise>
          <PermissionList modes={harness.permissionModes} value={value} onPick={choose} />
        </Rise>
      ) : harness ? (
        <Rise>
          <p className="text-ui text-ink-muted">{harness.label} has no permission modes to choose from.</p>
        </Rise>
      ) : null}
      <Rise>
        <Callout tone="info">
          Whatever you choose here, Director asks you before changes that matter in TurnPanel, like deleting
          things or changing who has access, and never handles passwords or keys.
        </Callout>
      </Rise>
      <Rise>
        <SettingsList label="Your jobs">
          <SettingRow
            label="Answer my own jobs' requests after"
            hint="When a job of yours waits on you this long, Director may answer it. Never while you have the job open."
          >
            <AnswerAfterSelect status={status} save={save} className={rowSelect} />
          </SettingRow>
        </SettingsList>
      </Rise>
      {save.error ? <Outcome error={save.error} /> : null}
      {ui}
      <StepFooter
        onBack={back}
        primary={
          <Button variant="primary" disabled={save.isPending || !harness} onClick={next}>
            Continue
          </Button>
        }
      />
    </>
  );
}

function Review({
  status,
  spaceName,
  harnessLabel,
  back,
}: {
  status: DirectorStatus;
  spaceName: string;
  harnessLabel: string;
  back: () => void;
}) {
  const me = useSession().data;
  const enable = useDirectorAction("director.enable");
  const { installed } = useDirectorHarnesses(status.spaceId);
  const harness = installed.find((h) => h.id === status.harness);
  const anyModel = Boolean(harness?.capabilities.anyModel);
  const harnessModels = useTool(
    "harnesses.models",
    { harness: harness?.id ?? "" },
    {
      space: status.spaceId ?? "",
      enabled: Boolean(status.spaceId && harness && !anyModel),
      staleTime: 60_000,
    },
  );
  const providerModels = useTool(
    "models.list",
    { spaceId: status.spaceId },
    { enabled: Boolean(status.spaceId && harness && anyModel), staleTime: 60_000, retry: false },
  );
  const signedOut = harness ? harnessSignedOut(harness, me?.id) : false;
  const mode = harness?.permissionModes.find(
    (p) => p.id === (status.permissionMode ?? harness.permissionMode),
  );
  const modelLabel = !status.model
    ? `${harnessLabel}'s default`
    : anyModel
      ? (providerModels.data?.items.find((m) => m.id === status.model)?.name ?? status.model)
      : harnessModelLabel(harnessModels.data?.items ?? [], status.model);
  const rows: [string, string][] = [
    ["Name", status.name],
    ["Harness", harnessLabel],
    ["Model", modelLabel],
    ["Permissions", mode?.label ?? "The harness's default"],
    [
      "Answers your jobs",
      status.answerAfterMinutes === null
        ? "Never"
        : status.answerAfterMinutes === 0
          ? "Right away"
          : `After ${minutesWords(status.answerAfterMinutes)}`,
    ],
    [
      "Heartbeat",
      status.heartbeatMinutes === null ? "Off" : `Every ${minutesWords(status.heartbeatMinutes)}`,
    ],
    ["Monthly budget", status.budget.capUsd === null ? "No limit" : `$${status.budget.capUsd}`],
  ];
  return (
    <>
      <StepHeading
        title={status.enabled ? "Finish setup" : "Turn on Director"}
        intro={
          status.enabled
            ? "Director carries on with these choices. Change any of it later in Settings."
            : "These choices run Director itself. In chat, you can tell Director which agents and models to prefer for different tasks or keep the defaults."
        }
      />
      {harness && signedOut && status.spaceId ? (
        <Rise>
          <Callout tone="warning">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="min-w-0 flex-1">
                {harness.label} isn't signed in yet. Sign in now so Director can run its first turn.
              </span>
              <HarnessSignInButton
                spaceId={status.spaceId}
                spaceName={spaceName}
                harness={harness}
                size="sm"
                variant="primary"
              />
            </div>
          </Callout>
        </Rise>
      ) : null}
      <Rise>
        <SettingsList label="Director's setup">
          {rows.map(([label, value]) => (
            <SettingRow key={label} label={label}>
              <span className="text-ui text-ink-muted">{value}</span>
            </SettingRow>
          ))}
        </SettingsList>
      </Rise>
      <Outcome error={enable.error} />
      <StepFooter
        onBack={back}
        primary={
          <Button variant="primary" disabled={enable.isPending} onClick={() => enable.mutate({})}>
            {status.enabled ? "Finish setup" : enable.isPending ? "Turning on" : "Turn on Director"}
          </Button>
        }
      />
    </>
  );
}
