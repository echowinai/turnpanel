import type { Job } from "@turnpanel/api";
import { useTool, useToolMutation } from "../api/hooks";
import { Button } from "../design/button";
import { Callout, ConfirmDialog } from "../design/kit";
import { toast } from "../design/toast";

/** The first name, for a sentence that would be long with the whole name. */
function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || name;
}

/**
 * Asks before a person takes over a job someone else started (jobs.md section 9, "Taking over a job"): it says the
 * job moves to their own accounts, what happens to a running turn, and which of their accounts it would need that
 * they haven't connected. A harness sign-in the job needs keeps the button off, with Sign in beside it.
 */
export function TakeOverDialog({
  open,
  onOpenChange,
  spaceId,
  jobId,
  ownerName,
  harnessLabel,
  onSignIn,
  onTakenOver,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  jobId: string;
  /** The owner's name; undefined until it has loaded. */
  ownerName: string | undefined;
  harnessLabel: string;
  /** Opens the harness's sign-in (the page closes this dialog for it; opening it again checks again). */
  onSignIn: (() => void) | undefined;
  onTakenOver?: (job: Job) => void;
}) {
  // Asked again each time it opens (the answer is stale at once), so a sign-in meanwhile counts.
  const check = useTool("jobs.takeOverCheck", { jobId }, { space: spaceId, enabled: open, staleTime: 0 });
  const takeOver = useToolMutation("jobs.takeOver", { space: spaceId });

  const whose = ownerName ? `${firstName(ownerName)}'s` : "theirs";
  const result = check.data;
  const required = result?.missing.filter((m) => m.required) ?? [];
  const optional = result?.missing.filter((m) => !m.required) ?? [];
  const blocked = result?.blocked ?? null;

  const confirm = () =>
    takeOver.mutate(
      { jobId },
      {
        onSuccess: (job) => {
          onOpenChange(false);
          toast("You took over this job. It runs on your accounts now.");
          onTakenOver?.(job);
        },
      },
    );

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) takeOver.reset();
        onOpenChange(next);
      }}
      title="Take over this job?"
      confirmLabel="Take over"
      pending={takeOver.isPending}
      confirmDisabled={!result || blocked !== null || required.length > 0}
      error={takeOver.error ?? check.error}
      onConfirm={confirm}
    >
      <p>
        It becomes your job and switches to your own accounts: your {harnessLabel} sign-in, your GitHub and
        your secrets. It never uses {whose} again, and nothing of theirs is shown to you.
      </p>
      <p>
        {result?.running ? "The running turn stops and then carries on under you. " : ""}
        {harnessLabel} starts a new session from the conversation so far, so nothing in the chat is lost.{" "}
        {ownerName ? firstName(ownerName) : "They"} will be told, and the chat shows that you took it over.
      </p>
      {blocked ? (
        <Callout tone="warning" role="status" title="You can't take over this job">
          {blocked}
        </Callout>
      ) : null}
      {required.length > 0 ? (
        <Callout tone="warning" role="status" title="Connect your account first">
          <span className="flex flex-col gap-2">
            {required.map((m) => (
              <span key={`${m.kind}:${m.harness ?? ""}`} className="flex flex-col items-start gap-2">
                <span>
                  This job runs on {m.label}, and you aren't signed in to it. {m.how}
                </span>
                {m.kind === "harness" && onSignIn ? (
                  <Button size="sm" variant="tonal" onClick={onSignIn}>
                    Sign in to {m.label}
                  </Button>
                ) : null}
              </span>
            ))}
          </span>
        </Callout>
      ) : null}
      {optional.map((m) => (
        <p key={`${m.kind}:${m.harness ?? ""}`} className="text-ui">
          You haven't connected {m.label}. {m.how}
        </p>
      ))}
      {!result && !check.error ? (
        <p role="status" className="text-ui">
          Checking your accounts…
        </p>
      ) : null}
    </ConfirmDialog>
  );
}
