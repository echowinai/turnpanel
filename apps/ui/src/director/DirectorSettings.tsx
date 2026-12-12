import { DIRECTOR_DEFAULTS, DIRECTOR_LIMITS, type DirectorStatus } from "@turnpanel/api";
import { useState } from "react";
import { Link } from "react-router";
import { DirectorActivity } from "../activity/ActivityList";
import { Button, field } from "../design/button";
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
import { DirectorHarnessSelect, DirectorModelPicker, useDirectorHarnesses } from "./DirectorControls";
import {
  directorStateWords,
  pausedWords,
  UNAVAILABLE_WORDS,
  useDirector,
  useDirectorAction,
} from "./useDirector";

const rowSelect = "!bg-sheet sm:!w-56";

const money = (usd: number) => `$${usd.toFixed(2)}`;

/** Heartbeat choices in minutes (director.md section 6): off, then 15 minutes up to a day. */
const HEARTBEATS = [15, 30, 60, 120, 240, 480, 720, 1440];
/** How long Director waits before answering the person's own jobs (director.md section 5). */
const ANSWER_AFTER = [0, 5, 10, 15, 30, 60, 120, 240];

const minutesWords = (m: number) =>
  m === 0
    ? "Right away"
    : m < 60
      ? `${m} minutes`
      : m % 60 === 0
        ? `${m / 60} ${m === 60 ? "hour" : "hours"}`
        : `${m} minutes`;

const NONE = "none";

/** Choices plus the current value when it isn't one of them (set from elsewhere), so the select never lies. */
function choices(values: readonly number[], current: number | null, off: string) {
  const all =
    current !== null && !values.includes(current) ? [...values, current].sort((a, b) => a - b) : values;
  return [{ value: NONE, label: off }, ...all.map((m) => ({ value: String(m), label: minutesWords(m) }))];
}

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
          <Switch
            label="Director"
            checked={status.enabled}
            disabled={switching}
            onCheckedChange={(on) => (on ? enable.mutate({}) : disable.mutate({}))}
          />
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
      <Group
        title="Budget"
        note="Director pauses when the month's estimated cost, its jobs included, reaches the budget."
      >
        <Budget status={status} save={save} />
      </Group>
      <Group title="Waking and answering">
        <SettingsList label="Waking and answering">
          <SettingRow label="Heartbeat" hint="How often Director wakes by itself to look around.">
            <Select
              className={rowSelect}
              label="Heartbeat"
              value={status.heartbeatMinutes === null ? NONE : String(status.heartbeatMinutes)}
              options={choices(
                HEARTBEATS.filter(
                  (m) =>
                    m >= DIRECTOR_LIMITS.heartbeatMinutes.min && m <= DIRECTOR_LIMITS.heartbeatMinutes.max,
                ),
                status.heartbeatMinutes,
                "Off",
              ).map((o) =>
                o.value === String(DIRECTOR_DEFAULTS.heartbeatMinutes) ? { ...o, hint: "Default" } : o,
              )}
              disabled={save.isPending}
              onValueChange={(v) => save.mutate({ heartbeatMinutes: v === NONE ? null : Number(v) })}
            />
          </SettingRow>
          <SettingRow
            label="Answer my own jobs' requests after"
            hint="When a job of yours waits on you this long, Director may answer it."
          >
            <Select
              className={rowSelect}
              label="Answer my own jobs' requests after"
              value={status.answerAfterMinutes === null ? NONE : String(status.answerAfterMinutes)}
              options={choices(ANSWER_AFTER, status.answerAfterMinutes, "Never")}
              disabled={save.isPending}
              onValueChange={(v) => save.mutate({ answerAfterMinutes: v === NONE ? null : Number(v) })}
            />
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

/** The monthly cap: a number of dollars or none, with this month's spend beside it. */
function Budget({
  status,
  save,
}: {
  status: DirectorStatus;
  save: ReturnType<typeof useDirectorAction<"director.settings.set">>;
}) {
  const saved = status.budget.capUsd === null ? "" : String(status.budget.capUsd);
  const [text, setText] = useState<string | null>(null);
  const shown = text ?? saved;
  const value = shown.trim() === "" ? null : Number(shown);
  const { min, max } = DIRECTOR_LIMITS.budgetUsdMonth;
  const invalid = value !== null && (!Number.isFinite(value) || value < min || value > max);
  const dirty = shown.trim() !== saved;
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (invalid || !dirty) return;
        save.mutate({ budgetUsdMonth: value }, { onSuccess: () => setText(null) });
      }}
    >
      <SettingsList label="Budget">
        <SettingRow
          label="Monthly budget"
          hint={`Spent this month: ${money(status.budget.spentUsd)}. Leave empty for no limit.`}
        >
          <span className="text-ui text-ink-muted">$</span>
          <input
            type="number"
            inputMode="decimal"
            aria-label="Monthly budget in dollars"
            placeholder="No limit"
            min={min}
            max={max}
            step="any"
            className={`${field} !w-32`}
            value={shown}
            onChange={(e) => setText(e.target.value)}
          />
          <Button type="submit" size="sm" variant="primary" disabled={!dirty || invalid || save.isPending}>
            Save
          </Button>
        </SettingRow>
      </SettingsList>
      {invalid ? (
        <Outcome error={new Error(`Enter a budget from $${min} to $${max}, or leave it empty.`)} />
      ) : null}
    </form>
  );
}
