import { useTool } from "../api/hooks";
import { field } from "../design/button";
import { Check, Group, Labeled, Select } from "../design/kit";
import { HarnessModelPicker } from "../models/HarnessModelPicker";
import { ModelPicker } from "../models/ModelPicker";
import {
  type ActionKind,
  DAY_LABELS,
  type Draft,
  describeTiming,
  type EveryUnit,
  type Timing,
  type TriggerKind,
} from "./draft";

const TRIGGERS: { value: TriggerKind; label: string; hint: string }[] = [
  {
    value: "schedule",
    label: "At a time I choose",
    hint: "A clock time, days of the week, or a repeating interval.",
  },
  {
    value: "webhook",
    label: "When its webhook is called",
    hint: "Another service sends a request to this automation's private address, and what it sends goes to the run.",
  },
  {
    value: "event",
    label: "When something happens in the space",
    hint: "A job finishes, a file appears, or an app announces an event.",
  },
  { value: "manual", label: "Only when I run it", hint: "It never starts on its own. Use Run now." },
];

const TIMINGS: { value: Timing; label: string }[] = [
  { value: "daily", label: "Every day at a clock time" },
  { value: "weekly", label: "On chosen days at a clock time" },
  { value: "every", label: "On a fixed interval" },
  { value: "cron", label: "A cron schedule" },
];

const UNITS: { value: EveryUnit; label: string }[] = [
  { value: "m", label: "minutes" },
  { value: "h", label: "hours" },
  { value: "d", label: "days" },
];

const NOTIFY: { value: string; label: string }[] = [
  { value: "failure", label: "Notify me when this fails" },
  { value: "success", label: "When a run succeeds" },
  { value: "approval", label: "When a job waits for approval" },
];

const mono = `${field} font-mono`;

const toggle = (list: string[], value: string, on: boolean) =>
  on ? (list.includes(value) ? list : [...list, value]) : list.filter((v) => v !== value);

/**
 * The editor for one automation (v1's detail page, in v2's terms): what starts it, what it does, and how a run
 * behaves. It edits a Draft; the page decides when to save.
 */
export function AutomationForm({
  draft,
  onChange,
  spaceId,
  mayEditJobs = true,
}: {
  draft: Draft;
  onChange: (next: Draft) => void;
  spaceId: string;
  mayEditJobs?: boolean;
}) {
  const set = (patch: Partial<Draft>) => onChange({ ...draft, ...patch });
  const harnesses = useTool("harnesses.list", {}, { space: spaceId });
  const jobs = useTool("jobs.list", { includeArchived: false, limit: 100 }, { space: spaceId });
  const installed = (harnesses.data?.items ?? []).filter((h) => h.installed);
  const chosen = installed.find((h) => h.id === draft.harness);
  const jobItems = jobs.data?.items ?? [];
  const trigger = TRIGGERS.find((t) => t.value === draft.trigger);
  const timingWords = describeTiming(draft);

  return (
    <div className="flex flex-col gap-10">
      <Group title="Details">
        <div className="grid gap-4 sm:grid-cols-2">
          <Labeled label="Name">
            <input
              className={field}
              maxLength={120}
              value={draft.name}
              onChange={(e) => set({ name: e.target.value })}
            />
          </Labeled>
          <Labeled label="Description" hint="Optional.">
            <input
              className={field}
              maxLength={500}
              value={draft.description}
              onChange={(e) => set({ description: e.target.value })}
            />
          </Labeled>
        </div>
      </Group>

      <Group title="When" note={trigger?.hint}>
        <Select<TriggerKind>
          label="What starts it"
          value={draft.trigger}
          onValueChange={(v) => set({ trigger: v })}
          options={TRIGGERS}
        />

        {draft.trigger === "schedule" ? (
          <div className="flex flex-col gap-4">
            <Select<Timing>
              label="Timing"
              value={draft.timing}
              onValueChange={(v) => set({ timing: v })}
              options={TIMINGS}
            />
            {draft.timing === "every" ? (
              <div className="grid grid-cols-2 gap-4">
                <Labeled label="Every">
                  <input
                    type="number"
                    min={1}
                    step={1}
                    className={mono}
                    value={draft.everyAmount}
                    onChange={(e) => set({ everyAmount: Math.max(1, Number(e.target.value) || 1) })}
                  />
                </Labeled>
                <Labeled label="Unit">
                  <Select<EveryUnit>
                    label="Unit"
                    value={draft.everyUnit}
                    onValueChange={(v) => set({ everyUnit: v })}
                    options={UNITS}
                  />
                </Labeled>
              </div>
            ) : draft.timing === "cron" ? (
              <div className="grid gap-4 sm:grid-cols-2">
                <Labeled label="Cron" hint="Five fields: minute, hour, day, month, weekday.">
                  <input
                    className={mono}
                    placeholder="0 8 * * MON"
                    value={draft.cron}
                    onChange={(e) => set({ cron: e.target.value })}
                  />
                </Labeled>
                <Labeled label="Time zone">
                  <input
                    className={mono}
                    placeholder="America/Chicago"
                    value={draft.timezone}
                    onChange={(e) => set({ timezone: e.target.value })}
                  />
                </Labeled>
              </div>
            ) : (
              <div className="flex flex-col gap-4">
                <div className="grid gap-4 sm:grid-cols-2">
                  <Labeled label="Clock time">
                    <input
                      type="time"
                      className={mono}
                      value={draft.time}
                      onChange={(e) => set({ time: e.target.value })}
                    />
                  </Labeled>
                  <Labeled label="Time zone">
                    <input
                      className={mono}
                      placeholder="America/Chicago"
                      value={draft.timezone}
                      onChange={(e) => set({ timezone: e.target.value })}
                    />
                  </Labeled>
                </div>
                {draft.timing === "weekly" ? (
                  <fieldset className="flex flex-col gap-2">
                    <legend className="mb-2 text-ui font-medium text-ink-muted">Days</legend>
                    <div className="flex flex-wrap gap-1.5">
                      {DAY_LABELS.map((label, day) => {
                        const on = draft.days.includes(day);
                        return (
                          <button
                            key={label}
                            type="button"
                            aria-pressed={on}
                            onClick={() =>
                              set({ days: on ? draft.days.filter((d) => d !== day) : [...draft.days, day] })
                            }
                            className={`h-8 min-w-12 rounded-full px-3 text-ui transition-colors duration-[140ms] coarse:h-11 ${
                              on
                                ? "bg-[var(--color-splash)] text-primary-content"
                                : "bg-well text-ink-muted hover:bg-wash hover:text-ink"
                            }`}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  </fieldset>
                ) : null}
              </div>
            )}
            {timingWords ? <p className="text-ui text-ink-muted">{timingWords}</p> : null}
            <Labeled
              label="If a run was missed while the space was off"
              hint="A run is missed when it is more than two minutes late."
            >
              <Select<Draft["missed"]>
                label="If a run was missed"
                value={draft.missed}
                onValueChange={(v) => set({ missed: v })}
                options={[
                  { value: "run_once", label: "Run once when it is back" },
                  { value: "skip", label: "Skip it and wait for the next time" },
                ]}
              />
            </Labeled>
          </div>
        ) : null}

        {draft.trigger === "webhook" ? (
          <div className="flex flex-col gap-4">
            <p className="text-ui text-ink-muted">
              Saving gives it a private address and a secret. The secret is shown once; you can make a new one
              any time, or paste the sender's own on its page.
            </p>
            <Check
              label="The sender signs its calls its own way"
              hint="For a service with its own signing key and header. Only calls signed that way are accepted."
              checked={draft.verify}
              onCheckedChange={(on) => set({ verify: on })}
            />
            {draft.verify ? (
              <div className="grid gap-4 sm:grid-cols-2">
                <Labeled label="Header" hint="Where the sender puts it.">
                  <input
                    className={mono}
                    placeholder="X-Signature"
                    maxLength={64}
                    value={draft.verifyHeader}
                    onChange={(e) => set({ verifyHeader: e.target.value })}
                  />
                </Labeled>
                <Labeled label="What the header holds">
                  <Select<Draft["verifyKind"]>
                    label="What the header holds"
                    value={draft.verifyKind}
                    onValueChange={(v) => set({ verifyKind: v })}
                    options={[
                      { value: "hmac", label: "A signature of the body (HMAC)" },
                      { value: "token", label: "The secret itself" },
                    ]}
                  />
                </Labeled>
                {draft.verifyKind === "hmac" ? (
                  <>
                    <Labeled label="Algorithm">
                      <Select<Draft["verifyAlgorithm"]>
                        label="Algorithm"
                        value={draft.verifyAlgorithm}
                        onValueChange={(v) => set({ verifyAlgorithm: v })}
                        options={[
                          { value: "sha256", label: "SHA-256" },
                          { value: "sha1", label: "SHA-1" },
                          { value: "sha512", label: "SHA-512" },
                        ]}
                      />
                    </Labeled>
                    <Labeled label="Written as">
                      <Select<Draft["verifyEncoding"]>
                        label="Written as"
                        value={draft.verifyEncoding}
                        onValueChange={(v) => set({ verifyEncoding: v })}
                        options={[
                          { value: "hex", label: "Hex" },
                          { value: "base64", label: "Base64" },
                        ]}
                      />
                    </Labeled>
                  </>
                ) : null}
                <Labeled label="Before the value" hint="Like sha256= or Bearer. Blank for none.">
                  <input
                    className={mono}
                    maxLength={32}
                    value={draft.verifyPrefix}
                    onChange={(e) => set({ verifyPrefix: e.target.value })}
                  />
                </Labeled>
              </div>
            ) : null}
            <Labeled
              label="Header that names each delivery"
              hint="A call repeating an id from the last day doesn't run again. Idempotency-Key always counts. Blank for none."
            >
              <input
                className={mono}
                placeholder="X-Delivery-Id"
                maxLength={64}
                value={draft.dedupeHeader}
                onChange={(e) => set({ dedupeHeader: e.target.value })}
              />
            </Labeled>
            <Check
              label="Don't run a call whose body repeats one from the last ten minutes"
              hint="For a sender that retries without an id. Leave it off when real calls can be identical."
              checked={draft.dedupeBody}
              onCheckedChange={(on) => set({ dedupeBody: on })}
            />
            {draft.action === "job" && draft.target === "new" ? (
              <Labeled
                label="Same job for calls with the same"
                hint="Paths into a JSON body, comma separated; the first that has a value is used. Blank starts a job for every call."
              >
                <input
                  className={mono}
                  placeholder="conversation.id, id"
                  maxLength={200}
                  value={draft.groupBy}
                  onChange={(e) => set({ groupBy: e.target.value })}
                />
              </Labeled>
            ) : null}
          </div>
        ) : null}

        {draft.trigger === "event" ? (
          <div className="flex flex-col gap-4">
            <fieldset className="flex flex-col gap-3">
              <legend className="mb-2 text-ui font-medium text-ink-muted">Listen for</legend>
              <Check
                label="A job finishes"
                hint="Never for a job this automation started."
                checked={draft.events.includes("job.finished")}
                onCheckedChange={(on) => set({ events: toggle(draft.events, "job.finished", on) })}
              />
              <Check
                label="A file is created"
                checked={draft.events.includes("file.created")}
                onCheckedChange={(on) => set({ events: toggle(draft.events, "file.created", on) })}
              />
            </fieldset>
            {draft.events.includes("file.created") ? (
              <Labeled
                label="Only under this folder"
                hint="Relative to the space folder. Blank means anywhere."
              >
                <input
                  className={mono}
                  placeholder="inbox"
                  value={draft.eventPath}
                  onChange={(e) => set({ eventPath: e.target.value })}
                />
              </Labeled>
            ) : null}
            <div className="grid gap-4 sm:grid-cols-2">
              <Labeled label="An app's event" hint="Blank to leave it out.">
                <input
                  className={mono}
                  placeholder="invoice.paid"
                  value={draft.appEvent}
                  onChange={(e) => set({ appEvent: e.target.value })}
                />
              </Labeled>
              {draft.appEvent.trim() ? (
                <Labeled label="From this app" hint="Blank means any app.">
                  <input
                    className={mono}
                    placeholder="app id"
                    value={draft.eventApp}
                    onChange={(e) => set({ eventApp: e.target.value })}
                  />
                </Labeled>
              ) : null}
            </div>
          </div>
        ) : null}
      </Group>

      <Group title="Then">
        <Select<ActionKind>
          label="What it does"
          value={draft.action}
          onValueChange={(v) => set({ action: v })}
          options={[
            { value: "job", label: "Give a job an instruction", hint: "A harness works on it." },
            { value: "program", label: "Run a program", hint: "A file in /space/bin. No model call." },
          ]}
        />

        {draft.action === "job" ? (
          <div className="flex flex-col gap-4">
            <Labeled label="Each run">
              <Select<Draft["target"]>
                label="Each run"
                value={draft.target}
                onValueChange={(v) => set({ target: v })}
                options={[
                  { value: "new", label: "Starts a new job" },
                  {
                    value: "temporary",
                    label: "Starts a temporary job",
                    hint: "Archived by itself once it's done.",
                  },
                  { value: "existing", label: "Continues one existing job" },
                ]}
              />
            </Labeled>
            {draft.target === "existing" ? (
              <Labeled
                label="Job"
                hint="Every run sends its instruction to this job. It is never replaced for you."
              >
                <Select
                  label="Job"
                  value={draft.jobId}
                  placeholder="Choose a job"
                  disabled={!mayEditJobs}
                  onValueChange={(v) => set({ jobId: v })}
                  options={[
                    ...(draft.jobId && !jobItems.some((j) => j.id === draft.jobId)
                      ? [{ value: draft.jobId, label: "A job that is not in the list", hint: draft.jobId }]
                      : []),
                    ...jobItems.map((j) => ({ value: j.id, label: j.title || "Untitled job" })),
                  ]}
                />
              </Labeled>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2">
                <Labeled label="Harness" hint="Blank uses the space's default.">
                  <Select
                    label="Harness"
                    value={draft.harness}
                    onValueChange={(v) => set({ harness: v, model: null, modelOptions: {} })}
                    options={[
                      { value: "", label: "The space's default" },
                      ...installed.map((h) => ({ value: h.id, label: h.label })),
                    ]}
                  />
                </Labeled>
                <Labeled label="Model">
                  {chosen && !chosen.capabilities.anyModel ? (
                    <HarnessModelPicker
                      spaceId={spaceId}
                      harness={chosen}
                      value={draft.model}
                      options={draft.modelOptions}
                      presentation="row"
                      onChange={(model, modelOptions) => set({ model, modelOptions })}
                    />
                  ) : (
                    <ModelPicker
                      value={draft.model}
                      onChange={(id) => set({ model: id, modelOptions: {} })}
                      spaceId={spaceId}
                    />
                  )}
                </Labeled>
              </div>
            )}
            <Labeled label="Instruction">
              <textarea
                className={`${field} h-auto min-h-32 py-3`}
                maxLength={20_000}
                value={draft.instruction}
                onChange={(e) => set({ instruction: e.target.value })}
              />
            </Labeled>
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            <Labeled label="Program" hint="A file in /space/bin.">
              <input
                className={mono}
                placeholder="sync-crm"
                value={draft.program}
                onChange={(e) => set({ program: e.target.value })}
              />
            </Labeled>
            <Labeled label="Arguments" hint="Separated by spaces. Quote one that has spaces.">
              <input
                className={mono}
                placeholder="--since 7d"
                value={draft.args}
                onChange={(e) => set({ args: e.target.value })}
              />
            </Labeled>
          </div>
        )}
      </Group>

      <Group title="Each run">
        <div className="grid gap-4 sm:grid-cols-2">
          <Labeled label="If the last run is still going">
            <Select<Draft["overlap"]>
              label="If the last run is still going"
              value={draft.overlap}
              onValueChange={(v) => set({ overlap: v })}
              options={[
                { value: "skip", label: "Skip this one" },
                { value: "queue", label: "Wait for it (one at most)" },
                { value: "parallel", label: "Run them together" },
              ]}
            />
          </Labeled>
          <Labeled label="Stop it after (minutes)">
            <input
              type="number"
              min={1}
              max={1440}
              className={mono}
              value={draft.timeoutMinutes}
              onChange={(e) =>
                set({ timeoutMinutes: Math.min(1440, Math.max(1, Number(e.target.value) || 1)) })
              }
            />
          </Labeled>
        </div>
        <fieldset className="flex flex-col gap-3">
          <legend className="mb-2 text-ui font-medium text-ink-muted">Tell the space's admins</legend>
          {NOTIFY.map((n) => (
            <Check
              key={n.value}
              label={n.label}
              checked={draft.notifyOn.includes(n.value)}
              onCheckedChange={(on) => set({ notifyOn: toggle(draft.notifyOn, n.value, on) })}
            />
          ))}
        </fieldset>
      </Group>
    </div>
  );
}
