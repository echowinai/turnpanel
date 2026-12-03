import { ArrowTopRightOnSquareIcon, TruckIcon } from "@heroicons/react/24/outline";
import { useId, useState } from "react";
import { Button, field } from "../design/button";
import { formatBytes } from "../design/format";
import { Callout, ConfirmDialog, Labeled } from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { useMoveMutation, useMoveTool } from "./api";
import { moveErrorWords, whenWords } from "./format";
import { SwitchSteps, UndoAndFinish } from "./MoveSettings";
import { type Move, type MovingDetails, movingDetails } from "./types";

export { movingDetails };

const POLL_MS = 2000;

/**
 * The page that replaces the app on the source once a move's switch starts (migration.md sections 6.1 and 6.4):
 * "Moving to another machine" with the switch's steps, then "This organization moved to <address>" with Undo and
 * Finish for the owner, and after finishing, Delete the old data. Everything else answers 503 or 410 meanwhile.
 */
export function MoveTakeover({ details }: { details: MovingDetails }) {
  // A moving or moved server answers only the move's own calls, not `people.me` (section 6.1), so who is signed in
  // is unknown here: `move.get` answers the organization's owner and admins, and the server checks Undo and
  // Finish again. Anyone else sees where the organization went.
  const move = useMoveTool(
    "move.get",
    { moveId: details.moveId },
    {
      refetchInterval: (d) =>
        !d || d.move.state === "switching" ? POLL_MS : d.move.state === "switched" ? 30_000 : false,
    },
  );
  const m = move.data?.move;
  const admin = Boolean(m);
  // The switch rolled back, or an undo finished: this machine is the organization again.
  if (m && (m.state === "rolled_back" || m.state === "cancelled" || m.state === "failed")) {
    return (
      <Frame>
        <h1 className="font-display text-h2 font-semibold text-ink">The organization runs here again</h1>
        <p className="text-ui text-ink-muted">
          {m.state === "rolled_back"
            ? (m.error?.message ?? "The move was undone, and everything starts again on this machine.")
            : "The move stopped before the switch; nothing changed here."}
        </p>
        <Button variant="primary" className="self-start" onClick={() => window.location.reload()}>
          Open TurnPanel
        </Button>
      </Frame>
    );
  }
  const moved = m ? m.state === "switched" || m.state === "finished" : details.reason === "moved";
  const to = details.to ?? m?.movedTo ?? m?.target?.address ?? null;
  return (
    <Frame>{moved ? <Moved move={m} to={to} owner={admin} /> : <Moving move={m} admin={admin} />}</Frame>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-frame px-4 py-10">
      <div className="flex w-full max-w-lg flex-col gap-4 rounded-lg bg-sheet p-6 shadow-float sm:p-8">
        <span
          aria-hidden="true"
          className="flex size-11 items-center justify-center rounded-md bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] text-splash-ink"
        >
          <TruckIcon className="size-6" />
        </span>
        {children}
      </div>
    </main>
  );
}

/** Section 6.1: the source is quiet while the switch runs. */
function Moving({ move, admin }: { move: Move | undefined; admin: boolean }) {
  return (
    <>
      <h1 className="font-display text-h2 font-semibold text-ink">Moving to another machine</h1>
      <p className="text-ui text-ink-muted">
        This organization is switching to its new machine. It takes a few minutes; this page follows it.
      </p>
      {admin && move ? (
        <SwitchSteps move={move} />
      ) : (
        <p className="text-micro text-ink-subtle" aria-live="polite">
          Jobs and spaces are paused. Come back in a few minutes.
        </p>
      )}
    </>
  );
}

/** Section 6.4: moved mode. Where it went, and for the owner Undo, Finish and, once finished, Delete the old data. */
function Moved({ move, to, owner }: { move: Move | undefined; to: string | null; owner: boolean }) {
  const url = to ? (to.startsWith("http") ? to : `https://${to}`) : null;
  return (
    <>
      <h1 className="font-display text-h2 font-semibold text-ink">This organization moved</h1>
      <p className="text-ui text-ink-muted">
        {to ? (
          <>
            It runs at <span className="font-mono text-ink">{to}</span> now
          </>
        ) : (
          "It runs on another machine now"
        )}
        {move?.switchedAt ? `, since ${whenWords(move.switchedAt)}.` : "."} Sign-ins don't move: sign in there
        once more, with the same account.
      </p>
      {url ? (
        <a href={url} className={`${buttonLinkClass("primary")} self-start`}>
          Go to {to}
          <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-4" />
        </a>
      ) : null}
      {owner && move?.state === "switched" ? (
        <div className="flex flex-col gap-2 border-t border-line pt-4">
          <p className="text-micro text-ink-subtle">
            This machine keeps everything until the move is finished.
          </p>
          <UndoAndFinish move={move} />
        </div>
      ) : null}
      {owner && move?.state === "finished" ? <DeleteOldData move={move} /> : null}
    </>
  );
}

/** Section 7.3: after finishing, the old data is set aside; delete it with the organization's name typed. */
function DeleteOldData({ move }: { move: Move }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const cleanup = useMoveMutation("move.cleanup", { onSuccess: () => setOpen(false) });
  return (
    <div className="flex flex-col gap-2 border-t border-line pt-4">
      {cleanup.data ? (
        <Callout tone="success">
          Deleted {formatBytes(cleanup.data.removedBytes)} of old data from this machine.
        </Callout>
      ) : (
        <>
          <p className="text-micro text-ink-subtle">
            The organization's old data is still on this machine, set aside. Delete it when you're sure.
          </p>
          <Button variant="danger" className="self-start" onClick={() => setOpen(true)}>
            Delete the old data
          </Button>
        </>
      )}
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Delete the old data?"
        confirmLabel="Delete the old data"
        danger
        pending={cleanup.isPending}
        error={cleanup.isError ? new Error(moveErrorWords(cleanup.error)) : null}
        confirmDisabled={!name.trim()}
        onConfirm={() => cleanup.mutate({ moveId: move.id, confirmName: name.trim() })}
      >
        <p>
          The copy that was set aside here is deleted for good. The organization keeps running on its new
          machine.
        </p>
        <Labeled label="Type the organization's name to confirm">
          <input
            id={id}
            className={field}
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoComplete="off"
          />
        </Labeled>
      </ConfirmDialog>
    </div>
  );
}
