import { PersonAvatar } from "../design/avatar";
import { Button } from "../design/button";
import type { JobOwner } from "../sidebar/JobRow";

/** The first name, for a sentence that would be long with the whole name. */
function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || name;
}

/** The sentence a read-only job page shows in the composer's place (jobs.md section 9). */
export function readOnlyJobSentence(owner: JobOwner | undefined): string {
  if (owner?.id === "space")
    return "This job runs as the space. You can read it; only a space admin can reply.";
  const who = owner ? firstName(owner.name) : "its owner";
  return owner
    ? `${who}'s job. You can read it; only ${who} can reply.`
    : "You can read this job; only the person who started it can reply.";
}

/**
 * What stands in for the composer on a job someone else started: the owner's face, one quiet line, and the
 * ways forward. Take over makes the person this job's owner, on their own accounts; fork makes them the owner of
 * a new job that carries on from this one; a space admin can also stop a running job. Approvals and questions in the transcript are read-only too.
 */
export function ReadOnlyJobNotice({
  owner,
  fork,
  takeOver,
  stop,
}: {
  owner: JobOwner | undefined;
  /** Absent where the harness can't fork; `blocked` says why it can't be done right now. */
  fork?: { run(): void; pending: boolean; blocked: string | null } | undefined;
  /** Present where the person may take the job over (jobs.md section 9); `blocked` says why not right now. */
  takeOver?: { run(): void; blocked: string | null } | undefined;
  /** Present for a space admin while a turn is running. */
  stop?: { run(): void; pending: boolean } | undefined;
}) {
  return (
    <div
      data-read-only-job
      className="mx-auto flex w-full max-w-[860px] flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-ui text-ink-muted sm:px-8"
    >
      {owner && owner.id !== "space" ? (
        <PersonAvatar name={owner.name} id={owner.id} image={owner.image} size="xs" />
      ) : null}
      <p className="min-w-0 flex-1">{readOnlyJobSentence(owner)}</p>
      {stop ? (
        <Button size="sm" variant="ghost" disabled={stop.pending} onClick={stop.run}>
          Stop
        </Button>
      ) : null}
      {takeOver ? (
        <span title={takeOver.blocked ?? undefined}>
          <Button size="sm" variant="neutral" disabled={takeOver.blocked !== null} onClick={takeOver.run}>
            Take over
          </Button>
        </span>
      ) : null}
      {fork ? (
        <span title={fork.blocked ?? undefined}>
          <Button
            size="sm"
            variant="neutral"
            disabled={fork.pending || fork.blocked !== null}
            onClick={fork.run}
          >
            Fork to continue
          </Button>
        </span>
      ) : null}
    </div>
  );
}
