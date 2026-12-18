import { ServerStackIcon } from "@heroicons/react/24/outline";
import type { serviceTools } from "@turnpanel/api";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { useToolMutation } from "../api/hooks";
import { Button } from "../design/button";
import { FormDialog, Group, Outcome } from "../design/kit";
import { Time } from "../design/time";
import { useReviewTarget } from "../jobs/useReviewTarget";

export function actorWords(a: serviceTools.ServiceActor, spaceId: string): ReactNode {
  if (a.type === "director") return "Director";
  if (a.type === "job")
    return (
      <Link className="link" to={`/spaces/${spaceId}/jobs/${a.id}`}>
        {a.name ?? "A job"}
      </Link>
    );
  if (a.type === "system") return "TurnPanel";
  return a.name ?? "Someone";
}

const fieldNames: Record<string, string> = {
  command: "Startup command",
  cwd: "Working folder",
  env: "Environment",
  startOnBoot: "Start with space",
  healthCheck: "Health check",
  dependsOn: "Dependencies",
  runAs: "Identity",
  restart: "Restart policy",
};

function display(value: unknown) {
  return JSON.stringify(value, null, 2) ?? "Unset";
}

// Highlight the changed span without interpreting or reformatting shell syntax.
function comparison(before: string, after: string) {
  let start = 0,
    end = 0;
  while (start < before.length && before[start] === after[start]) start++;
  while (end < Math.min(before.length, after.length) - start && before.at(-1 - end) === after.at(-1 - end))
    end++;
  const render = (compact: boolean) =>
    ([before, after] as const).map((value, index) => {
      const stop = value.length - end;
      const label = index ? "Proposed" : "Current";
      return (
        <div key={label} className="min-w-0">
          <div className={`mb-1 text-micro font-medium ${index ? "text-accent-deep" : "text-ink-muted"}`}>
            {label}
          </div>
          <pre
            dir="ltr"
            className="whitespace-pre-wrap rounded-md bg-well p-2.5 font-mono text-micro text-ink-muted [overflow-wrap:anywhere]"
          >
            {compact && start > 42 ? `…${value.slice(start - 40, start)}` : value.slice(0, start)}
            <mark className={`text-ink ${index ? "bg-accent/20" : "bg-error/15"}`}>
              {value.slice(start, stop)}
            </mark>
            {compact && end > 42 ? `${value.slice(stop, stop + 40)}…` : value.slice(stop)}
          </pre>
        </div>
      );
    });
  if (start <= 42 && end <= 42) return render(false);
  return (
    <>
      {render(true)}
      <details>
        <summary className="cursor-pointer text-micro text-link">
          Full values including unchanged text
        </summary>
        <div className="mt-2 flex flex-col gap-2">{render(false)}</div>
      </details>
    </>
  );
}

export function ReviewUpdate({
  inline = false,
  service,
  spaceName,
  proposal,
  spaceId,
  refresh,
}: {
  inline?: boolean;
  service: serviceTools.ServiceView;
  spaceName?: string | undefined;
  proposal: serviceTools.ServiceProposal;
  spaceId: string;
  refresh: () => void;
}) {
  const review = useToolMutation("services.reviewUpdate", { space: spaceId, onSuccess: refresh });
  const decide = (approve: boolean) => review.mutate({ id: service.id, proposalId: proposal.id, approve });
  const current = service.definition;
  const next = proposal.definition;
  const fields = Object.keys({ ...current, ...next }) as (keyof typeof current)[];
  const restarting =
    proposal.requiresRestart && ["running", "starting", "waiting", "restarting"].includes(service.status);
  const [open, setOpen] = useState(false);
  const changes = fields.flatMap((key) => {
    const before = display(current[key]),
      after = display(next[key]);
    if (before === after) return [];
    return [{ key, label: fieldNames[key] ?? key.charAt(0).toUpperCase() + key.slice(1), before, after }];
  });
  const target = useReviewTarget<HTMLDivElement>("proposal", inline ? undefined : proposal.id);
  const title = `Update ${service.name}${spaceName ? ` in ${spaceName}` : ""}?`;
  const locked = review.isPending || review.isSuccess;
  const actions = (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
      {inline && (
        <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Back to chat
        </Button>
      )}
      <Button className="ml-auto" size="sm" variant="ghost" disabled={locked} onClick={() => decide(false)}>
        Reject update
      </Button>
      <Button
        size="sm"
        variant="tonal"
        className="max-sm:w-full"
        disabled={locked}
        onClick={() => decide(true)}
      >
        {restarting ? "Approve and restart" : "Approve update"}
      </Button>
    </div>
  );
  const details = (
    <div
      className={`flex min-w-0 flex-col gap-4 text-ui ${inline ? "min-h-0 overflow-y-auto overscroll-contain" : ""}`}
    >
      <p className="text-ink-muted">
        {actorWords(proposal.by, spaceId)} proposed this <Time iso={proposal.proposedAt} />.{" "}
        {restarting
          ? "Approving restarts the service."
          : "Current settings stay in effect until you approve."}
      </p>
      {changes.map(({ key, label, before, after }) => (
        <div key={key} className="flex min-w-0 flex-col gap-2">
          <h4 className="font-medium">{label}</h4>
          {comparison(before, after)}
        </div>
      ))}
    </div>
  );
  if (!inline)
    return (
      <div ref={target} tabIndex={-1}>
        <Group title={title}>
          {details}
          <div className="mt-3">{actions}</div>
          <Outcome error={review.error} />
        </Group>
      </div>
    );
  const first = changes[0];
  return (
    <>
      <div className="flex min-w-0 items-center gap-2.5 rounded-lg border border-warning/30 bg-sheet p-2.5">
        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-warning/10 text-warning-ink">
          <ServerStackIcon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-ui font-semibold" title={title}>
            {title}
          </p>
          <p className="text-micro text-ink-muted">
            {first?.label}
            {changes.length > 1 ? ` + ${changes.length - 1} more` : ""}
            {restarting ? <span className="text-warning-ink"> · Restart required</span> : null}
          </p>
        </div>
        <Button variant="tonal" size="sm" onClick={() => setOpen(true)}>
          Review
        </Button>
      </div>
      <FormDialog wide title={title} open={open} onOpenChange={setOpen}>
        {details}
        <Outcome error={review.error} />
        {actions}
      </FormDialog>
    </>
  );
}
