import { CheckCircleIcon, XCircleIcon } from "@heroicons/react/20/solid";
import { useQueryClient } from "@tanstack/react-query";
import { useStreamTopic, useTool, useToolMutation } from "../../api/hooks";
import type { ToolOutput } from "../../api/tools";
import { Button } from "../../design/button";
import { formatBytes, pluralise } from "../../design/format";
import { Chip, Loaded, Meter, Outcome } from "../../design/kit";
import { OutcomeBlock, Rise, StepFooter, StepHeading } from "../../design/onboarding";
import { useSetup } from "../context";

type Status = ToolOutput<"import.status">;
type Step = Status["steps"][number];

const STATE_WORDS: Record<Step["status"], string> = {
  pending: "Waiting",
  running: "Working",
  done: "Done",
  failed: "Stopped",
  skipped: "Skipped",
};

/** The v1 import (screens.md section 8): what would come over, live progress per step, then the report. */
export function ImportPage() {
  const client = useQueryClient();
  const { advance, back, isLast, skipCost } = useSetup();
  const detect = useTool("import.detect", {});
  const status = useTool("import.status", {}, { enabled: detect.data?.found === true });
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["tool", "import.status"] });
    void client.invalidateQueries({ queryKey: ["tool", "import.report"] });
  };
  const start = useToolMutation("import.start", { onSuccess: refresh });
  useStreamTopic("workspace:import", undefined, refresh);
  const state = status.data?.state ?? "idle";
  const report = useTool("import.report", {}, { enabled: state === "complete" });
  const finish = isLast("import") ? "Finish setup" : "Continue";

  return (
    <>
      <StepHeading
        title="Bring over v1"
        intro="Brings over people, spaces, jobs, secrets, models and automations. v1's files are never changed."
      />
      <Loaded query={detect} label="Looking for v1" rows={3}>
        {(d) => {
          if (!d.found)
            return (
              <>
                <Rise>
                  <OutcomeBlock tone="neutral" title="No v1 install was found on this machine">
                    There is nothing to bring over.
                  </OutcomeBlock>
                </Rise>
                <StepFooter
                  onBack={() => back("import")}
                  primary={
                    <Button variant="primary" onClick={() => advance("import", "skipped")}>
                      {finish}
                    </Button>
                  }
                />
              </>
            );
          if (d.alreadyImported && state === "idle")
            return (
              <>
                <Rise>
                  <OutcomeBlock tone="success" title="This organization was already imported from v1" />
                </Rise>
                <StepFooter
                  onBack={() => back("import")}
                  primary={
                    <Button variant="primary" onClick={() => advance("import", "done")}>
                      {finish}
                    </Button>
                  }
                />
              </>
            );
          return (
            <>
              {state === "idle" ? (
                <Rise className="flex flex-col gap-3">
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
                  <Outcome error={start.error} />
                </Rise>
              ) : (
                <Progress status={status.data} collapsed={state === "complete"} />
              )}
              {state === "failed" && status.data?.error ? (
                <Rise>
                  <OutcomeBlock tone="danger" title="The import stopped">
                    {status.data.error} It carries on from where it stopped: steps that finished are kept, not
                    repeated.
                  </OutcomeBlock>
                </Rise>
              ) : null}
              {state === "failed" ? <Outcome error={start.error} /> : null}
              {state === "complete" ? (
                <Loaded query={report} label="Reading the report" rows={3}>
                  {(r) => <Report report={r} />}
                </Loaded>
              ) : null}
              <StepFooter
                onBack={state === "running" ? undefined : () => back("import")}
                onSkip={state === "idle" ? () => advance("import", "skipped") : undefined}
                skipNote={skipCost("import")}
                skipLabel="Skip the import"
                primary={
                  state === "complete" ? (
                    <Button variant="primary" onClick={() => advance("import", "done")}>
                      {finish}
                    </Button>
                  ) : state === "running" ? (
                    <Button variant="primary" disabled>
                      Importing
                    </Button>
                  ) : (
                    <Button variant="primary" disabled={start.isPending} onClick={() => start.mutate({})}>
                      {start.isPending ? "Starting" : state === "failed" ? "Try again" : "Bring it over"}
                    </Button>
                  )
                }
              />
            </>
          );
        }}
      </Loaded>
    </>
  );
}

export function Count({ label, n }: { label: string; n: number }) {
  return (
    <div className="flex flex-col-reverse">
      <dt className="text-ui text-ink-subtle">{label}</dt>
      <dd className="font-mono text-h3">{n}</dd>
    </div>
  );
}

/** Each step by name with its own counts; the meter counts finished steps, which are known up front. */
export function Progress({ status, collapsed }: { status: Status | undefined; collapsed: boolean }) {
  const steps = status?.steps ?? [];
  const finished = steps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const list = (
    <ol aria-label="Import steps" className="flex flex-col">
      {steps.map((s) => (
        <li key={s.id} className="flex items-start gap-3 rounded-sm px-3 py-2">
          <StepGlyph status={s.status} />
          <div className="min-w-0 flex-1">
            <p className="text-body">
              {s.label}
              {s.total > 0 && s.status === "running" ? (
                <span className="ml-2 font-mono text-ui text-ink-muted">
                  {s.done} of {s.total}
                </span>
              ) : null}
            </p>
            {s.message ? (
              <p className="text-ui text-ink-muted [overflow-wrap:anywhere]">{s.message}</p>
            ) : null}
          </div>
          <span
            className={`text-ui ${s.status === "failed" ? "font-medium text-error-ink" : "text-ink-subtle"}`}
          >
            {STATE_WORDS[s.status]}
          </span>
        </li>
      ))}
    </ol>
  );
  if (collapsed)
    return (
      <Rise>
        <details className="rounded-md bg-well px-4 py-3 text-ui">
          <summary className="font-medium">
            {finished} of {steps.length} steps finished
          </summary>
          <div className="mt-2">{list}</div>
        </details>
      </Rise>
    );
  return (
    <Rise className="flex flex-col gap-3">
      <Meter label="Import progress" value={finished} max={Math.max(steps.length, 1)} warn={false} />
      <p role="status" className="font-mono text-micro text-ink-muted">
        {finished} of {steps.length} steps finished
      </p>
      {list}
    </Rise>
  );
}

function StepGlyph({ status }: { status: Step["status"] }) {
  if (status === "done")
    return <CheckCircleIcon aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-accent-deep" />;
  if (status === "failed")
    return <XCircleIcon aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-error-ink" />;
  return (
    <span aria-hidden="true" className="mt-1 flex size-5 shrink-0 items-center justify-center">
      <span
        className={`size-3 rounded-full ${status === "running" ? "working-ring bg-[var(--color-accent)]" : "bg-line"}`}
      />
    </span>
  );
}

export function Report({ report }: { report: ToolOutput<"import.report"> }) {
  const moved = Object.entries(report.moved).filter(([, n]) => n > 0);
  return (
    <>
      <Rise className="flex flex-col gap-3">
        <OutcomeBlock
          tone={report.verification.ok && report.verification.v1Untouched ? "success" : "warning"}
          title={
            report.verification.ok
              ? "Everything that came over was checked against v1"
              : "Some checks didn't match"
          }
        >
          {report.verification.v1Untouched
            ? "v1's files are unchanged."
            : "A v1 file changed while the import ran."}
        </OutcomeBlock>
        {moved.length > 0 ? (
          <ul aria-label="What came over" className="flex flex-wrap gap-2">
            {moved.map(([kind, n]) => (
              <li key={kind}>
                <Chip>
                  {humanise(kind)}&nbsp;<span className="font-mono">{n}</span>
                </Chip>
              </li>
            ))}
          </ul>
        ) : null}
      </Rise>
      {/* The list of what to look at is long and specific; the summary says what matters, and the list waits closed. */}
      <Rise className="flex flex-col gap-3">
        <OutcomeBlock tone="info" title="TurnPanel 2 works differently">
          This is a big change, not an update: spaces are sandboxes, agents run inside them, and scripts, apps
          and schedules work in new ways. Your work came over, but take a moment to revisit the workflows you
          rely on. TurnPanel v1 still works and its data is untouched, so you can keep using it while you move
          over.
        </OutcomeBlock>
      </Rise>
      {report.attention.length > 0 ? (
        <Rise>
          <details className="group rounded-md bg-well px-4 py-3 text-ui">
            <summary className="cursor-pointer font-medium text-ink">
              Show the {pluralise(report.attention.length, "detail")} to look at
            </summary>
            <p className="mt-2 text-ui text-ink-muted">
              Nothing here blocks you. Work through it when you like.
            </p>
            <ul className="mt-1 flex flex-col">
              {report.attention.map((a) => (
                <li
                  key={`${a.kind}-${a.spaceId ?? ""}-${a.title}`}
                  className="flex gap-3 rounded-sm px-3 py-2"
                >
                  <span
                    aria-hidden="true"
                    className="mt-1 size-4 shrink-0 rounded-full border-2 border-ink-subtle"
                  />
                  <div className="min-w-0">
                    <p className="text-body font-medium">{a.title}</p>
                    <p className="text-ui text-ink-muted [overflow-wrap:anywhere]">{a.detail}</p>
                  </div>
                </li>
              ))}
            </ul>
          </details>
        </Rise>
      ) : null}
      {report.needsPassword.length > 0 ? (
        <Rise className="flex flex-col gap-2">
          <h2 className="font-display text-h3 font-semibold">People who need a password</h2>
          <ul className="flex flex-col gap-2">
            {report.needsPassword.map((p) => (
              <li key={p.personId} className="rounded-md bg-well px-4 py-3 text-ui">
                <p className="font-medium">{p.name || p.email || "You"}</p>
                <p className="font-mono text-micro text-ink-muted [overflow-wrap:anywhere]">
                  {p.link ?? "Ask an admin for a link."}
                </p>
              </li>
            ))}
          </ul>
        </Rise>
      ) : null}
      {report.invitations.length > 0 ? (
        <p className="text-ui text-ink-muted">
          {pluralise(report.invitations.length, "invitation")} made for{" "}
          {report.invitations.map((i) => i.email).join(", ")}. The links are shown once, under Organization,
          People.
        </p>
      ) : null}
      {report.skipped.length + report.notImported.length > 0 ? (
        <Rise>
          <details className="rounded-md bg-well px-4 py-3 text-ui">
            <summary className="font-medium">
              Left behind ({report.skipped.length + report.notImported.length})
            </summary>
            <ul className="mt-2 flex flex-col gap-1 text-ink-muted">
              {[...report.skipped, ...report.notImported].map((x) => (
                <li key={x.what}>
                  {x.what}: {x.reason}
                </li>
              ))}
            </ul>
          </details>
        </Rise>
      ) : null}
    </>
  );
}

/** "skillFiles" becomes "Skill files": the report's own keys are code names. */
const humanise = (key: string) => {
  const words = key.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};
