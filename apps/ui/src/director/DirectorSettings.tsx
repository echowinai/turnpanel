import type { DirectorStatus } from "@turnpanel/api";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { DirectorActivity } from "../activity/ActivityList";
import { Button } from "../design/button";
import {
  Callout,
  Chip,
  ConfirmDialog,
  Group,
  Loaded,
  Outcome,
  Select,
  SettingRow,
  SettingsList,
  SettingsSkeleton,
  Switch,
} from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import {
  AnswerAfterSelect,
  Budget,
  DirectorHarnessSelect,
  DirectorModelPicker,
  DirectorNameField,
  HeartbeatSelect,
  PublicReadRules,
  useDirectorHarnesses,
} from "./DirectorControls";
import { DirectorVoiceSettings } from "./DirectorVoice";
import {
  directorStateWords,
  pausedWords,
  UNAVAILABLE_WORDS,
  useDirector,
  useDirectorAction,
} from "./useDirector";

const rowSelect = "!bg-sheet sm:!w-56";

/** Settings > Director (screens.md section 7, director.md section 10): one person's own agent. */
export function DirectorSettings() {
  const director = useDirector();
  return (
    <Loaded
      query={director}
      label="Loading Director"
      skeleton={<SettingsSkeleton label="Loading Director" rows={6} />}
    >
      {(status) =>
        status.available ? (
          <Body status={status} />
        ) : (
          <Callout tone="info">
            {(status.unavailableReason && UNAVAILABLE_WORDS[status.unavailableReason]) ||
              "Director isn't available to you here."}
          </Callout>
        )
      }
    </Loaded>
  );
}

function Body({ status }: { status: DirectorStatus }) {
  const enable = useDirectorAction("director.enable");
  const disable = useDirectorAction("director.disable");
  const pause = useDirectorAction("director.pause");
  const resume = useDirectorAction("director.resume");
  const reset = useDirectorAction("director.reset");
  const save = useDirectorAction("director.settings.set");
  const [confirming, setConfirming] = useState(false);
  const paused = status.state === "paused";
  const mayResume = paused && (status.pausedReason === "person" || status.pausedReason === "budget");
  const { installed } = useDirectorHarnesses(status.spaceId);
  const harness = installed.find((h) => h.id === status.harness);
  const switching = enable.isPending || disable.isPending;
  const error = enable.error ?? disable.error ?? pause.error ?? resume.error ?? reset.error ?? save.error;
  return (
    <div className="flex flex-col gap-6">
      {paused ? (
        <Callout tone={status.pausedReason === "budget" ? "danger" : "warning"} role="status">
          {pausedWords(status.pausedReason)}
        </Callout>
      ) : null}
      <SettingsList label="Director">
        <SettingRow
          label="Director"
          hint={
            status.enabled
              ? "On. It works in a space of its own."
              : "Off. Turning it on makes its space and a chat."
          }
        >
          {status.enabled ? (
            <Chip tone={paused ? "warning" : "splash"}>{directorStateWords(status)}</Chip>
          ) : null}
          {status.enabled || status.setUp ? (
            <Switch
              label="Director"
              checked={status.enabled}
              disabled={switching}
              onCheckedChange={(on) => (on ? enable.mutate({}) : disable.mutate({}))}
            />
          ) : (
            // The first time, Director is turned on through its setup (director.md section 11).
            <Link to="/director" className={buttonLinkClass("primary")}>
              Set up Director
            </Link>
          )}
        </SettingRow>
        {status.enabled ? (
          <SettingRow
            label={paused ? "Paused" : "Pause"}
            hint={
              paused
                ? "Nothing wakes it until it is resumed."
                : "Stops its turn and waking until you resume it."
            }
          >
            {paused ? (
              mayResume ? (
                <Button size="sm" disabled={resume.isPending} onClick={() => resume.mutate({})}>
                  Resume
                </Button>
              ) : null
            ) : (
              <Button size="sm" disabled={pause.isPending} onClick={() => pause.mutate({})}>
                Pause
              </Button>
            )}
          </SettingRow>
        ) : null}
      </SettingsList>
      <Group title="Name" note="Shown on its replies and what it calls itself.">
        <SettingsList label="Name">
          <SettingRow label="Name">
            <DirectorNameField status={status} save={save} />
          </SettingRow>
        </SettingsList>
      </Group>
      <Group title="Agent" note="What Director runs on. A change applies between turns.">
        {status.spaceId ? (
          <SettingsList label="Agent">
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
            {harness && harness.permissionModes.length > 0 ? (
              <SettingRow
                label="Permission mode"
                hint="How Director asks before shell commands and file edits."
              >
                <Select
                  className={rowSelect}
                  label="Permission mode"
                  value={status.permissionMode ?? harness.permissionMode}
                  options={harness.permissionModes.map((m) => ({
                    value: m.id,
                    label: m.label,
                    hint: m.description,
                  }))}
                  disabled={save.isPending}
                  onValueChange={(permissionMode) => save.mutate({ permissionMode })}
                />
              </SettingRow>
            ) : null}
            <SettingRow label="Harnesses" hint="Install or update harnesses in the Director space.">
              <Link to={`/spaces/${status.spaceId}/settings/tools`} className={buttonLinkClass("neutral")}>
                Manage harnesses
              </Link>
            </SettingRow>
          </SettingsList>
        ) : (
          <p className="text-ui text-ink-muted">Turn Director on to choose its harness and model.</p>
        )}
      </Group>
      {status.spaceId ? <DirectorVoiceSettings spaceId={status.spaceId} /> : null}
      <Group
        title="Budget"
        note="Director pauses when the month's estimated cost, its jobs included, reaches the budget."
      >
        <Budget status={status} save={save} />
      </Group>
      <Group
        title="Public web reads"
        note="Let jobs Director starts and their sub-jobs read public pages without asking each time. Choose only sites you trust with anonymous requests."
      >
        <PublicReadRules status={status} save={save} />
      </Group>
      <Group title="Waking and answering">
        <SettingsList label="Waking and answering">
          <SettingRow
            label="Delegate job decisions"
            hint="Let Director approve one-time commands using signed-in clients and desktop control for one turn, and give jobs it started a mode that asks less, such as Allow edits. The job’s model can see screenshots and window text. Only you can allow future turns or let a job act without asking. Turning this off puts those jobs back."
          >
            <Switch
              label="Delegate job decisions"
              checked={status.delegateJobDecisions === true}
              disabled={save.isPending}
              onCheckedChange={(on) => save.mutate({ delegateJobDecisions: on })}
            />
          </SettingRow>
          <SettingRow label="Heartbeat" hint="How often Director wakes by itself to look around.">
            <HeartbeatSelect status={status} save={save} className={rowSelect} />
          </SettingRow>
          <SettingRow
            label="Answer my own jobs' requests after"
            hint="When a job of yours waits on you this long, Director may answer it."
          >
            <AnswerAfterSelect status={status} save={save} className={rowSelect} />
          </SettingRow>
        </SettingsList>
      </Group>
      {status.spaceId ? (
        <Group
          title="What Director did"
          note="Its changes in every space, newest first. Reading isn't listed."
        >
          <DirectorActivity spaceId={status.spaceId} />
        </Group>
      ) : null}
      {status.setUp ? <RunSetupAgain /> : null}
      {status.enabled ? (
        <Group
          title="Start over"
          note="Archives its current conversation and starts a new one. Memory, skills and everything it made stay."
        >
          <div>
            <Button variant="neutral" disabled={reset.isPending} onClick={() => setConfirming(true)}>
              Start over
            </Button>
          </div>
        </Group>
      ) : null}
      <Outcome error={error} />
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Start over?"
        confirmLabel="Start over"
        pending={reset.isPending}
        error={reset.error}
        onConfirm={() => reset.mutate({}, { onSuccess: () => setConfirming(false) })}
      >
        <p>
          This conversation is archived and Director starts a new one. Its memory, skills and everything it
          made stay.
        </p>
      </ConfirmDialog>
    </div>
  );
}

/** Shows Director's setup again on its page (director.md section 11). */
function RunSetupAgain() {
  const restart = useDirectorAction("director.setup.restart");
  const navigate = useNavigate();
  return (
    <Group
      title="Setup"
      note="Go through Director's setup again. Its current settings are the starting point."
    >
      <div className="flex flex-col gap-2">
        <div>
          <Button
            variant="neutral"
            disabled={restart.isPending}
            onClick={() => restart.mutate({}, { onSuccess: () => navigate("/director") })}
          >
            Run setup again
          </Button>
        </div>
        <Outcome error={restart.error} />
      </div>
    </Group>
  );
}
