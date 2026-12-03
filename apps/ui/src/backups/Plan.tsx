import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTool } from "../api/hooks";
import { Button, field } from "../design/button";
import { Check, FormDialog, Labeled, Outcome, RadioGroup, Select, Switch } from "../design/kit";
import { refreshBackups, useBackupsMutation } from "./api";
import type { BackupPlan, Retention, Schedule } from "./types";

const HOURS = Array.from({ length: 12 }, (_, i) => i + 1);
const SCHEDULE_KINDS = [
  { value: "daily", label: "Daily" },
  { value: "hourly", label: "Hourly" },
] as const;

const clamp = (n: number, max: number) => Math.min(max, Math.max(0, Math.round(Number.isFinite(n) ? n : 0)));

/**
 * The plan for one target (section 5): on or off, when it runs (daily at a time in the node's time zone, or every
 * 1 to 12 hours), how many restore points it keeps, and which spaces it holds.
 */
export function PlanDialog({
  open,
  onOpenChange,
  plan,
  targetName,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  plan: BackupPlan;
  targetName: string;
}) {
  return (
    <FormDialog open={open} onOpenChange={onOpenChange} title={`Plan for ${targetName}`}>
      {/* Mounted per opening, so every opening starts from the saved plan. */}
      {open ? <PlanForm plan={plan} onDone={() => onOpenChange(false)} /> : null}
    </FormDialog>
  );
}

function PlanForm({ plan, onDone }: { plan: BackupPlan; onDone: () => void }) {
  const client = useQueryClient();
  const spaces = useTool("spaces.list", {});
  const [enabled, setEnabled] = useState(plan.enabled);
  const [kind, setKind] = useState<Schedule["kind"]>(plan.schedule.kind);
  const [at, setAt] = useState(plan.schedule.kind === "daily" ? plan.schedule.at : "02:30");
  const [every, setEvery] = useState(plan.schedule.kind === "hourly" ? plan.schedule.every : 1);
  // A daily time in a zone of its own (a managed target's file sets one) keeps it when the time changes here.
  const ownZone = plan.schedule.kind === "daily" ? plan.schedule.timeZone : undefined;
  const [retention, setRetention] = useState<Retention>(plan.retention);
  const [all, setAll] = useState(plan.scope.spaces === "all");
  const [chosen, setChosen] = useState<string[]>(plan.scope.spaces === "all" ? [] : plan.scope.spaces);
  const save = useBackupsMutation("backups.plan.set", {
    onSuccess: () => {
      refreshBackups(client);
      onDone();
    },
  });
  const nothingKept = retention.daily + retention.weekly + retention.monthly === 0;
  const noSpaces = !all && chosen.length === 0;
  const list = (spaces.data?.items ?? []).filter((s) => !s.archivedAt);
  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (nothingKept || noSpaces || !/^\d{2}:\d{2}$/.test(at)) return;
        save.mutate({
          targetId: plan.targetId,
          enabled,
          schedule:
            kind === "daily" ? { kind, at, ...(ownZone ? { timeZone: ownZone } : {}) } : { kind, every },
          retention,
          scope: { spaces: all ? "all" : chosen },
        });
      }}
    >
      <div className="flex items-center justify-between gap-4">
        <div className="flex flex-col gap-0.5">
          <span className="text-ui font-medium text-ink">Back up on a schedule</span>
          <span className="text-micro text-ink-subtle">
            Off, it backs up only when you choose Back up now.
          </span>
        </div>
        <Switch label="Back up on a schedule" checked={enabled} onCheckedChange={setEnabled} />
      </div>

      <fieldset className="m-0 flex flex-col gap-3 border-0 p-0" disabled={!enabled}>
        <legend className="mb-2 text-ui font-medium text-ink-muted">When</legend>
        <RadioGroup
          label="How often"
          variant="segmented"
          value={kind}
          onValueChange={setKind}
          options={SCHEDULE_KINDS}
          disabled={!enabled}
          className="self-start"
        />
        {kind === "daily" ? (
          <Labeled
            label="At"
            hint={ownZone ? `In ${plan.timeZone} time.` : `In the node's time zone, ${plan.timeZone}.`}
          >
            <input
              type="time"
              required
              className={`${field} !w-32 font-mono`}
              value={at}
              onChange={(e) => setAt(e.target.value)}
            />
          </Labeled>
        ) : (
          <Labeled label="Every">
            <Select
              label="Every"
              width="w-40"
              value={String(every)}
              onValueChange={(v) => setEvery(Number(v))}
              options={HOURS.map((h) => ({ value: String(h), label: h === 1 ? "1 hour" : `${h} hours` }))}
              disabled={!enabled}
            />
          </Labeled>
        )}
      </fieldset>

      <fieldset className="m-0 flex flex-col gap-3 border-0 p-0">
        <legend className="mb-2 text-ui font-medium text-ink-muted">Keep</legend>
        <div className="grid grid-cols-3 gap-3">
          {(
            [
              ["daily", "Daily", 365],
              ["weekly", "Weekly", 260],
              ["monthly", "Monthly", 120],
            ] as const
          ).map(([key, label, max]) => (
            <Labeled key={key} label={label}>
              <input
                type="number"
                min={0}
                max={max}
                step={1}
                className={`${field} font-mono`}
                value={retention[key]}
                onChange={(e) => setRetention((r) => ({ ...r, [key]: clamp(Number(e.target.value), max) }))}
              />
            </Labeled>
          ))}
        </div>
        <p
          className={`text-micro ${nothingKept ? "text-error-ink" : "text-ink-subtle"}`}
          role={nothingKept ? "alert" : undefined}
        >
          {nothingKept
            ? "Keep at least one restore point."
            : "The newest restore point of each day, week and month is kept that many times. Pinned ones are always kept."}
        </p>
      </fieldset>

      <fieldset className="m-0 flex flex-col gap-3 border-0 p-0">
        <legend className="mb-2 text-ui font-medium text-ink-muted">Which spaces</legend>
        <RadioGroup
          label="Which spaces"
          value={all ? "all" : "chosen"}
          onValueChange={(v) => setAll(v === "all")}
          options={[
            { value: "all", label: "All spaces", hint: "New spaces are included as they are made." },
            { value: "chosen", label: "Chosen spaces", hint: "Only the spaces ticked below." },
          ]}
        />
        {all ? null : (
          <div className="flex flex-col gap-2 pl-4">
            {list.map((s) => (
              <Check
                key={s.id}
                label={s.name}
                checked={chosen.includes(s.id)}
                onCheckedChange={(on) =>
                  setChosen((c) => (on ? [...c, s.id] : c.filter((id) => id !== s.id)))
                }
              />
            ))}
            {noSpaces ? (
              <p role="alert" className="text-micro text-error-ink">
                Choose at least one space.
              </p>
            ) : null}
          </div>
        )}
      </fieldset>

      <Outcome error={save.error} />
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={save.isPending || nothingKept || noSpaces}>
          {save.isPending ? "Saving" : "Save plan"}
        </Button>
      </div>
    </form>
  );
}
