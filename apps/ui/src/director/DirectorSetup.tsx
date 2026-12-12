import type { DirectorStatus, Space } from "@turnpanel/api";
import { type ReactNode, useState } from "react";
import { useTool } from "../api/hooks";
import { PermissionList, usePermissionChoice } from "../composer/PermissionControl";
import { Button } from "../design/button";
import { Callout, Outcome, PageSkeleton, SettingRow, SettingsList } from "../design/kit";
import { type ProgressStep, Rise, StepFooter, StepHeading, StepProgress } from "../design/onboarding";
import { m, staggerGroup } from "../motion";
import { ToolCard } from "../settings/Tools";
import { Sheet } from "../shell/Sheet";
import {
  AnswerAfterSelect,
  Budget,
  DirectorHarnessSelect,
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

const rowSelect = "!bg-sheet sm:!w-56";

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
              <InSpace status={status} spaceId={status.spaceId} step={step} go={go} />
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
          <Point>Starts and watches jobs, and keeps apps, automations and spaces in shape.</Point>
          <Point>
            Asks you before anything that matters, like deleting things or changing who has access.
          </Point>
          <Point>Can answer your jobs' requests while you are away, and tells you why.</Point>
        </ul>
      </Rise>
      <Rise>
        <p className="text-ui text-ink-subtle">
          A few choices first: which harness it runs on, how much it asks, and how often it checks in. You can
          change all of them later in Settings.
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
            : "Turns Director on with its default harness, asking before commands and checking in every hour."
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
}: {
  status: DirectorStatus;
  spaceId: string;
  step: StepId;
  go: (offset: number) => void;
}) {
  const space = useTool("spaces.get", {}, { space: spaceId });
  const save = useDirectorAction("director.settings.set");
  const harnesses = useDirectorHarnesses(spaceId);
  if (!space.data || harnesses.isPending)
    return space.error ? <Outcome error={space.error} /> : <PageSkeleton label="Loading Director's space" />;
  const back = () => go(-1);
  const next = () => go(1);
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
    case "harnesses":
      return (
        <>
          <StepHeading
            title="Install harnesses"
            intro="A harness is the agent program Director runs on. Install the ones you want to choose from, and sign in where one asks you to."
          />
          <Rise>
            <ul className="grid gap-3">
              {(harnesses.data?.items ?? []).map((h) => (
                <ToolCard key={h.id} h={h} spaceId={spaceId} space={space.data as Space} />
              ))}
            </ul>
          </Rise>
          <StepFooter
            onBack={back}
            primary={
              <Button variant="primary" disabled={harnesses.installed.length === 0} onClick={next}>
                Continue
              </Button>
            }
          />
        </>
      );
    case "agent":
      return (
        <>
          <StepHeading
            title="Choose its harness and model"
            intro="Director runs on this by default. Only installed harnesses are listed."
          />
          <Rise>
            <SettingsList label="Harness and model">
              <SettingRow label="Harness">
                <div className="w-full sm:w-56">
                  <DirectorHarnessSelect status={status} save={save} className="!bg-sheet" />
                </div>
              </SettingRow>
              <SettingRow label="Model" align="top">
                <div className="w-full sm:w-56">
                  <DirectorModelPicker status={status} save={save} />
                </div>
              </SettingRow>
            </SettingsList>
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
      return <Review status={status} harnessLabel={current?.label ?? status.harness} back={back} />;
    default:
      return null;
  }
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
  harnessLabel,
  back,
}: {
  status: DirectorStatus;
  harnessLabel: string;
  back: () => void;
}) {
  const enable = useDirectorAction("director.enable");
  const { installed } = useDirectorHarnesses(status.spaceId);
  const harness = installed.find((h) => h.id === status.harness);
  const mode = harness?.permissionModes.find(
    (p) => p.id === (status.permissionMode ?? harness.permissionMode),
  );
  const rows: [string, string][] = [
    ["Name", status.name],
    ["Harness", harnessLabel],
    ["Model", status.model ?? `${harnessLabel}'s default`],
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
            : "Here is how it will start. Change any of it later in Settings."
        }
      />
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
