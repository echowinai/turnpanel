import { CheckCircleIcon } from "@heroicons/react/24/outline";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { moveTools } from "@turnpanel/api";
import { useEffect, useId, useState } from "react";
import { Link } from "react-router";
import { useApi } from "../api/hooks";
import { useSession } from "../auth/session";
import { useBackups } from "../backups/api";
import { Button, field } from "../design/button";
import { writeClipboard } from "../design/clipboard";
import { formatBytes } from "../design/format";
import {
  Callout,
  Chip,
  ConfirmDialog,
  EmptyState,
  Group,
  Labeled,
  Meter,
  RadioGroup,
  Sections,
  Select,
  SettingRow,
  SettingsList,
  SettingsSkeleton,
} from "../design/kit";
import { moveKey, useMoveMutation, useMoveTool } from "./api";
import {
  activeMove,
  copyWords,
  downtimeWords,
  isOver,
  moveErrorWords,
  reasonWords,
  STATE_WORDS,
  STEP_WORDS,
  TRANSPORTS,
  untilWords,
  whenWords,
} from "./format";
import type { Move, MoveTransport } from "./types";

const POLL_MS = 2000;
const UNDO_CHOICES = [
  { value: "1", label: "1 hour" },
  { value: "24", label: "24 hours" },
  { value: "72", label: "3 days" },
  { value: "168", label: "7 days" },
] as const;

/**
 * Settings > Move to another machine (migration.md section 11.2), in the Data group. The organization owner moves the
 * organization: the plan, the code for the other machine, the words both show, the copy, the switch and the undo.
 * Admins see where a move is; only the owner acts (section 2).
 */
export function MoveSection() {
  const me = useSession().data;
  const owner = me?.role === "owner";
  const list = useMoveTool(
    "move.list",
    {},
    { refetchInterval: (d) => (d && activeMove(d.moves) ? POLL_MS : false) },
  );
  // The code is shown once, when the move starts (section 3.1); a reload makes a new one.
  const [code, setCode] = useState<string | null>(null);

  if (list.isPending) return <SettingsSkeleton label="Loading moves" />;
  if (list.isError)
    return (
      <Callout tone="danger" role="alert" title="Can't read the moves">
        {moveErrorWords(list.error)}
      </Callout>
    );
  const moves = list.data.moves;
  const current = activeMove(moves);
  const last = current ? undefined : moves[0];

  return (
    <Sections>
      <ReceiveMove />
      {current ? (
        <MoveInProgress move={current} code={code} onCode={setCode} owner={owner} />
      ) : owner ? (
        <>
          {last ? <LastOutcome move={last} /> : null}
          <PlanAndStart onStarted={setCode} />
        </>
      ) : (
        <>
          {last ? <LastOutcome move={last} /> : null}
          <EmptyState title="Only the organization's owner moves it">
            Moving this organization to another machine copies everything there, then switches over. Ask the
            owner if this organization should move.
          </EmptyState>
        </>
      )}
    </Sections>
  );
}

/** Receiving is available after setup too, but never overwrites existing work. */
function ReceiveMove() {
  const api = useApi();
  const eligibility = useQuery({
    queryKey: ["move-eligibility"],
    queryFn: () => api.getJson<moveTools.SetupMoveEligibility>("/api/v1/setup/move/eligibility"),
  });
  return (
    <Group title="Move from another TurnPanel">
      <p className="text-ui text-ink-muted">
        Import a move code or a .tpmove file with its corresponding code. Move files are encrypted moves,
        separate from backup restore points.
      </p>
      <p className="text-ui text-ink-muted">
        {eligibility.isPending
          ? "Checking whether this installation is empty."
          : eligibility.isError
            ? "Can't check eligibility. Open the receiving flow to try again."
            : eligibility.data.eligible
              ? "This installation is empty. Its setup account and preferences will be replaced by the source; existing work is never merged."
              : `${eligibility.data.reason} Keep this installation and receive on a separate fresh installation or a new Cloud instance. No data deletion is needed.`}
      </p>
      <Link to="/setup/move" className="text-ui font-medium text-splash-ink hover:underline">
        Import a move
      </Link>
      <p className="text-micro text-ink-subtle">
        To export instead, use Move to another machine below on the source. For a file, keep the move code
        with the .tpmove file. Making the file pauses the source; use Undo there if receiving fails.
      </p>
    </Group>
  );
}

/** What happened to the newest move, once it's over. */
function LastOutcome({ move }: { move: Move }) {
  if (move.state === "finished") return null;
  const tone = move.state === "cancelled" ? "neutral" : "warning";
  const title =
    move.state === "rolled_back"
      ? "The last move was rolled back"
      : move.state === "failed"
        ? "The last move stopped"
        : "The last move was cancelled";
  return (
    <Callout tone={tone} title={title}>
      {move.error?.message ??
        (move.state === "cancelled"
          ? "Nothing changed on this machine."
          : "Everything runs on this machine again, as before the move.")}
    </Callout>
  );
}

/** Step 1 (section 11.2): what moves, what doesn't, the blockers, and how to carry it. */
function PlanAndStart({ onStarted }: { onStarted: (code: string) => void }) {
  const client = useQueryClient();
  const [transport, setTransport] = useState<Exclude<MoveTransport, "cloud">>("direct");
  const [targetId, setTargetId] = useState("");
  const [undoHours, setUndoHours] = useState<string>("24");
  const [confirmFile, setConfirmFile] = useState(false);
  const plan = useMoveTool(
    "move.plan",
    transport === "s3" && targetId ? { transport, targetId } : { transport },
  );
  const targets = useBackups("backups.targets.list", {}, { enabled: transport === "s3" });
  const start = useMoveMutation("move.start", {
    onSuccess: (r) => {
      onStarted(r.code);
      setConfirmFile(false);
      void client.invalidateQueries({ queryKey: moveKey("move.list") });
    },
  });
  useEffect(() => {
    const first = targets.data?.items[0]?.id;
    if (transport === "s3" && !targetId && first) setTargetId(first);
  }, [transport, targetId, targets.data]);

  const p = plan.data;
  const blocked = (p?.blockers.length ?? 0) > 0;
  const noTarget = transport === "s3" && !targetId;
  const go = () =>
    start.mutate({
      transport,
      undoHours: Number(undoHours),
      ...(transport === "s3" && targetId ? { targetId } : {}),
    });

  return (
    <>
      <Group
        title="What moves"
        note="It keeps running here while it copies, then switches over in a few minutes. Everyone signs in once more on the other machine."
      >
        {plan.isPending ? (
          <SettingsSkeleton label="Measuring what moves" rows={2} />
        ) : plan.isError ? (
          <Callout tone="danger" role="alert">
            {moveErrorWords(plan.error)}
          </Callout>
        ) : p ? (
          <SettingsList label="What moves">
            <SettingRow
              label="Everything in the organization"
              hint="People, spaces with their files and disks, apps, automations, settings and the audit log."
            >
              <span className="font-mono text-ui tabular-nums text-ink">{formatBytes(p.sizeBytes)}</span>
            </SettingRow>
            {p.spaces.map((s) => (
              <SettingRow
                key={s.id}
                label={s.name}
                hint={s.sandbox === "vm" ? "Virtual machine" : "Container"}
              >
                <span className="font-mono text-micro tabular-nums text-ink-muted">
                  {formatBytes(s.bytes)}
                </span>
              </SettingRow>
            ))}
          </SettingsList>
        ) : null}
        {p && p.notMoved.length > 0 ? (
          <div className="flex flex-col gap-1">
            <h3 className="text-ui font-medium text-ink">Not moved</h3>
            <ul className="flex list-disc flex-col gap-0.5 pl-5 text-ui text-ink-muted">
              {p.notMoved.map((n) => (
                <li key={n.what}>
                  <span className="text-ink">{n.what}</span>: {n.why}
                </li>
              ))}
            </ul>
            {p.configDiffers.length > 0 ? (
              <p className="text-micro text-ink-subtle">
                Settings that belong to this machine stay here; set them again on the other one:{" "}
                {p.configDiffers.join(", ")}.
              </p>
            ) : null}
          </div>
        ) : null}
        {p?.blockers.map((b) => (
          <Callout key={b.reason} tone="warning" title="This organization can't move yet" role="status">
            {reasonWords(b.reason)} {b.detail}
          </Callout>
        ))}
      </Group>

      <Group title="How to carry it">
        <RadioGroup
          label="How to carry the organization"
          value={transport}
          onValueChange={setTransport}
          options={(["direct", "s3", "file"] as const).map((t) => {
            // The plan says which this organization may use (air-gapped mode allows direct and file, section 2).
            const offer = p?.transports.find((x) => x.transport === t);
            const off = offer !== undefined && !offer.available;
            return {
              value: t,
              label: TRANSPORTS[t].label,
              hint: off && offer?.why ? offer.why : TRANSPORTS[t].line,
              disabled: off,
            };
          })}
        />
        {transport === "s3" ? (
          targets.data && targets.data.items.length === 0 ? (
            <Callout tone="info" title="Add a backup bucket first">
              A move through a bucket uses one of the organization's backup targets and builds on its backups.{" "}
              <Link className="font-medium text-splash-ink hover:underline" to="/settings/backups">
                Add one in Backups
              </Link>
            </Callout>
          ) : (
            <Labeled label="Bucket">
              <Select
                value={targetId}
                onValueChange={setTargetId}
                placeholder="Choose a bucket"
                options={(targets.data?.items ?? []).map((t) => ({ value: t.id, label: t.name }))}
              />
            </Labeled>
          )
        ) : null}
        <Labeled label="Undo window" hint="How long after the switch you can still go back to this machine.">
          <Select
            value={undoHours}
            onValueChange={setUndoHours}
            options={UNDO_CHOICES}
            disabled={transport === "file"}
          />
        </Labeled>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="primary"
            disabled={!p || blocked || noTarget || start.isPending}
            onClick={() => (transport === "file" ? setConfirmFile(true) : go())}
          >
            {start.isPending
              ? "Starting"
              : transport === "file"
                ? "Stop and make the file"
                : "Get a move code"}
          </Button>
          {p && !blocked && transport === "direct" && p.needsSourceBytes > p.sourceFreeBytes ? (
            <span className="text-micro text-warning-ink">
              This machine needs {formatBytes(p.needsSourceBytes)} free for a direct move and has{" "}
              {formatBytes(p.sourceFreeBytes)}.
            </span>
          ) : null}
        </div>
        {start.isError && !confirmFile ? (
          <p role="alert" className="text-ui text-error-ink">
            {moveErrorWords(start.error)}
          </p>
        ) : null}
      </Group>

      <ConfirmDialog
        open={confirmFile}
        onOpenChange={setConfirmFile}
        title="Stop here and make the file?"
        confirmLabel="Stop and make the file"
        danger
        pending={start.isPending}
        error={start.error}
        onConfirm={go}
      >
        <p>
          With a file, making it is the switch: this organization stops on this machine now (jobs, automations
          and spaces) and the file holds everything. Load it on the other machine, in setup's Move from
          another TurnPanel. You can undo here to start it again.
        </p>
      </ConfirmDialog>
    </>
  );
}

/** Steps 2 to 5: the code, the words, the copy, the switch, the undo. */
function MoveInProgress({
  move,
  code,
  onCode,
  owner,
}: {
  move: Move;
  code: string | null;
  onCode: (c: string) => void;
  owner: boolean;
}) {
  return (
    <>
      <Group
        title="This move"
        actions={<Chip tone={move.state === "switched" ? "success" : "info"}>{STATE_WORDS[move.state]}</Chip>}
      >
        {move.state === "paired" && !move.awaitingConfirmation ? (
          <CodeStep move={move} code={code} onCode={onCode} owner={owner} />
        ) : move.state === "paired" && move.awaitingConfirmation ? (
          <ConfirmStep move={move} owner={owner} />
        ) : move.state === "seeding" || move.state === "ready_to_switch" ? (
          <CopyStep move={move} owner={owner} />
        ) : move.state === "switching" ? (
          <SwitchSteps move={move} />
        ) : move.state === "switched" ? (
          <SwitchedStep move={move} owner={owner} />
        ) : null}
      </Group>
      {move.state === "paired" || move.state === "seeding" || move.state === "ready_to_switch" ? (
        owner ? (
          <CancelMove move={move} />
        ) : null
      ) : null}
    </>
  );
}

/** Step 2: the code with Copy, where to use it, its expiry, and a new one (section 3.1). */
function CodeStep({
  move,
  code,
  onCode,
  owner,
}: {
  move: Move;
  code: string | null;
  onCode: (c: string) => void;
  owner: boolean;
}) {
  const rotate = useMoveMutation("move.code", { onSuccess: (r) => onCode(r.code) });
  const expires = new Date(Date.parse(move.createdAt) + 24 * 3600_000).toISOString();
  return (
    <div className="flex flex-col gap-3">
      {code ? (
        <>
          <p className="text-ui text-ink">
            On the other machine, open TurnPanel's setup and choose{" "}
            <strong>Move from another TurnPanel</strong>, or run{" "}
            <code className="font-mono text-micro">turnpanel move receive</code>, and give it this code:
          </p>
          <MoveCode code={code} />
          <p className="text-micro text-ink-subtle">
            Valid {untilWords(expires)}, for one machine. Anyone with it can ask for a copy, so share it only
            with the other machine. This page waits for it.
          </p>
        </>
      ) : (
        <p className="text-ui text-ink-muted">
          The code is shown once. {owner ? "Make a new one to see it again; the old one stops working." : ""}
        </p>
      )}
      <div className="flex items-center gap-3" aria-live="polite">
        <span className="inline-flex items-center gap-2 text-micro text-ink-muted">
          <span aria-hidden="true" className="size-2 motion-safe:animate-pulse rounded-full bg-accent" />
          Waiting for the other machine
        </span>
        {owner ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={rotate.isPending}
            onClick={() => rotate.mutate({ moveId: move.id })}
          >
            {code ? "Make a new code" : "Show a new code"}
          </Button>
        ) : null}
      </div>
      {rotate.isError ? (
        <p role="alert" className="text-ui text-error-ink">
          {moveErrorWords(rotate.error)}
        </p>
      ) : null}
    </div>
  );
}

/** The code, whole and wrapped (it is one long line), selectable, with Copy. */
function MoveCode({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
      <textarea
        readOnly
        aria-label="Move code"
        value={code}
        rows={3}
        onFocus={(e) => e.currentTarget.select()}
        className={`${field} h-auto min-w-0 flex-1 resize-none break-all py-2 font-mono text-micro`}
      />
      <Button
        size="sm"
        variant="neutral"
        className="self-start"
        onClick={() => {
          void writeClipboard(code);
          setCopied(true);
        }}
      >
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

/** Step 3: a machine used the code; the owner types the words it shows (section 3.3). */
function ConfirmStep({ move, owner }: { move: Move; owner: boolean }) {
  const client = useQueryClient();
  const id = useId();
  const [words, setWords] = useState("");
  const confirm = useMoveMutation("move.confirm", {
    onSuccess: () => void client.invalidateQueries({ queryKey: moveKey("move.list") }),
  });
  const t = move.target;
  return (
    <div className="flex flex-col gap-3">
      <Callout tone="info" title="A machine used the code">
        {t ? (
          <span>
            {t.address ? <span className="font-mono">{t.address}</span> : "A machine"} ({t.platform}, {t.arch}
            , TurnPanel {t.turnpanelVersion}). Key{" "}
            <span className="break-all font-mono text-micro">{t.fingerprint}</span>
          </span>
        ) : null}
      </Callout>
      {owner ? (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            confirm.mutate({ moveId: move.id, checkPhrase: words });
          }}
        >
          <Labeled
            label="The words the other machine shows"
            hint="Type the six words in order. This makes sure the copy goes to the machine you mean."
          >
            <input
              id={id}
              required
              autoComplete="off"
              spellCheck={false}
              className={`${field} font-mono`}
              value={words}
              onChange={(e) => setWords(e.target.value)}
            />
          </Labeled>
          {confirm.isError ? (
            <p role="alert" className="text-ui text-error-ink">
              {moveErrorWords(confirm.error)}
            </p>
          ) : null}
          <Button
            type="submit"
            variant="primary"
            className="self-start"
            disabled={confirm.isPending || !words.trim()}
          >
            {confirm.isPending ? "Checking" : "Confirm and start copying"}
          </Button>
        </form>
      ) : (
        <p className="text-ui text-ink-muted">The owner confirms the words the other machine shows.</p>
      )}
    </div>
  );
}

/** Step 4: the copy's progress, then Switch now or at a time (section 11.2). */
function CopyStep({ move, owner }: { move: Move; owner: boolean }) {
  const client = useQueryClient();
  const [confirmNow, setConfirmNow] = useState(false);
  const [at, setAt] = useState("");
  const atId = useId();
  const refresh = () => void client.invalidateQueries({ queryKey: moveKey("move.list") });
  const sw = useMoveMutation("move.switch", {
    onSuccess: () => {
      setConfirmNow(false);
      refresh();
    },
  });
  const p = move.progress;
  const ready = move.state === "ready_to_switch";
  const scheduled = ready && move.switchAt && Date.parse(move.switchAt) > Date.now() ? move.switchAt : null;
  return (
    <div className="flex flex-col gap-4">
      {p ? (
        <section aria-label="Copy progress" className="flex flex-col gap-2 rounded-md bg-well px-4 py-3">
          <p className="text-ui font-medium text-ink">{p.phase}</p>
          <Meter label="Copy progress" value={p.bytesDone} max={Math.max(1, p.bytesTotal)} warn={false} />
          <p className="min-h-5 font-mono text-micro text-ink-muted" aria-live="polite">
            {copyWords(p)}
          </p>
        </section>
      ) : ready ? (
        <Callout tone="success" title="Ready to switch">
          The other machine holds a copy and keeps it up to date while you wait. The switch pauses everything
          here, copies the last changes and starts the organization there: {downtimeWords(move)} without
          TurnPanel.
        </Callout>
      ) : null}
      {move.target?.address ? (
        <p className="text-micro text-ink-subtle">
          To <span className="font-mono">{move.target.address}</span>
        </p>
      ) : null}
      {scheduled ? (
        <Callout tone="info" title={`Switching ${whenWords(scheduled)}`}>
          Everyone signed in sees a notice from 30 minutes before.
        </Callout>
      ) : null}
      {ready && owner ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-end gap-3">
            <Button variant="primary" disabled={sw.isPending} onClick={() => setConfirmNow(true)}>
              Switch now
            </Button>
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (at) sw.mutate({ moveId: move.id, at: new Date(at).toISOString() });
              }}
            >
              <Labeled label="Or switch at">
                <input
                  id={atId}
                  type="datetime-local"
                  className={field}
                  value={at}
                  onChange={(e) => setAt(e.target.value)}
                />
              </Labeled>
              <Button type="submit" variant="tonal" disabled={!at || sw.isPending}>
                {scheduled ? "Change the time" : "Schedule"}
              </Button>
            </form>
          </div>
          {sw.isError && !confirmNow ? (
            <p role="alert" className="text-ui text-error-ink">
              {moveErrorWords(sw.error)}
            </p>
          ) : null}
        </div>
      ) : null}
      <ConfirmDialog
        open={confirmNow}
        onOpenChange={setConfirmNow}
        title="Switch to the other machine now?"
        confirmLabel="Switch now"
        pending={sw.isPending}
        error={sw.error}
        onConfirm={() => sw.mutate({ moveId: move.id, at: "now" })}
      >
        <p>
          Running jobs get a minute's notice, then everything here pauses and the organization starts on the
          other machine, {downtimeWords(move)} from now. If it doesn't start healthy, it comes back here by
          itself.
        </p>
        <p className="mt-2">Sign-ins don't move: everyone signs in once more on the other machine.</p>
      </ConfirmDialog>
    </div>
  );
}

/** The switch's steps as they happen (section 6). Also on the moving page. */
export function SwitchSteps({ move }: { move: Move }) {
  const done = new Set(move.steps.filter((s) => s.ok).map((s) => s.step));
  const current = STEP_WORDS.find((s) => !done.has(s.step))?.step;
  return (
    <ol aria-label="Switch progress" className="flex flex-col gap-2">
      {STEP_WORDS.filter((s) => s.step !== "switched").map((s) => {
        const ok = done.has(s.step);
        const now = s.step === current;
        return (
          <li key={s.step} className="flex items-center gap-2 text-ui">
            {ok ? (
              <CheckCircleIcon aria-hidden="true" className="size-5 text-accent-deep" />
            ) : (
              <span
                aria-hidden="true"
                className={`ml-1.5 mr-1 size-2 rounded-full ${now ? "motion-safe:animate-pulse bg-accent" : "bg-ink-subtle/40"}`}
              />
            )}
            <span className={ok ? "text-ink" : now ? "font-medium text-ink" : "text-ink-subtle"}>
              {s.label}
              <span className="sr-only">{ok ? ", done" : now ? ", now" : ", next"}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** Step 5: where it went, Undo until the time shown, Finish now (section 7). */
function SwitchedStep({ move, owner }: { move: Move; owner: boolean }) {
  return (
    <div className="flex flex-col gap-3">
      <Callout tone="success" title="The organization runs on the other machine">
        {(move.movedTo ?? move.target?.address) ? (
          <>
            Now at <span className="font-mono">{move.movedTo ?? move.target?.address}</span>.{" "}
          </>
        ) : null}
        {move.switchedAt ? `Switched ${whenWords(move.switchedAt)}` : null}
        {move.downtimeSeconds
          ? `, ${Math.max(1, Math.round(move.downtimeSeconds / 60))} minutes without TurnPanel.`
          : "."}{" "}
        Everyone signs in there once more.
      </Callout>
      {move.transport === "file" ? (
        <Callout tone="info" title="The move file">
          On this machine, write it with{" "}
          <code className="font-mono text-micro">turnpanel move export {move.id} --out move.tpmove</code>,
          then load it on the other machine with its code, in setup's Move from another TurnPanel.
        </Callout>
      ) : null}
      {owner ? <UndoAndFinish move={move} /> : null}
    </div>
  );
}

/** Undo (the other machine's changes since the switch are lost) and Finish now. Shared with the moved page. */
export function UndoAndFinish({ move, onDone }: { move: Move; onDone?: () => void }) {
  const client = useQueryClient();
  const [undoing, setUndoing] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [targetOff, setTargetOff] = useState(false);
  const after = () => {
    setUndoing(false);
    setFinishing(false);
    void client.invalidateQueries({ queryKey: moveKey("move.list") });
    onDone?.();
  };
  const undo = useMoveMutation("move.undo", { onSuccess: after });
  const finish = useMoveMutation("move.finish", { onSuccess: after });
  const open = move.undoUntil ? Date.parse(move.undoUntil) > Date.now() : false;
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        {open ? (
          <Button variant="neutral" onClick={() => setUndoing(true)}>
            Undo the move
          </Button>
        ) : null}
        <Button variant="ghost" onClick={() => setFinishing(true)}>
          Finish now
        </Button>
        {open && move.undoUntil ? (
          <span className="text-micro text-ink-subtle">You can undo {untilWords(move.undoUntil)}.</span>
        ) : null}
      </div>
      <ConfirmDialog
        open={undoing}
        onOpenChange={setUndoing}
        title="Undo the move?"
        confirmLabel="Undo the move"
        danger
        pending={undo.isPending}
        error={undo.error}
        onConfirm={() => undo.mutate({ moveId: move.id, ...(targetOff ? { targetOff: true } : {}) })}
      >
        <p>
          The other machine stops and the organization runs here again, as it was at the switch. Anything done
          on the other machine since then is lost.
        </p>
        <label className="mt-3 flex items-start gap-2 text-ui text-ink">
          <input
            type="checkbox"
            className="mt-1"
            checked={targetOff}
            onChange={(e) => setTargetOff(e.target.checked)}
          />
          <span>
            The other machine is turned off
            <span className="block text-micro text-ink-subtle">
              Only if it can't be reached: two machines must never run the organization at once.
            </span>
          </span>
        </label>
      </ConfirmDialog>
      <ConfirmDialog
        open={finishing}
        onOpenChange={setFinishing}
        title="Finish the move now?"
        confirmLabel="Finish now"
        pending={finish.isPending}
        error={finish.error}
        onConfirm={() => finish.mutate({ moveId: move.id })}
      >
        <p>
          The move can't be undone after this. The data here is set aside; you can delete it or start this
          machine fresh afterwards.
        </p>
      </ConfirmDialog>
    </>
  );
}

/** Cancel before the switch: nothing changes here, the other machine goes back to a fresh install (section 5.4). */
function CancelMove({ move }: { move: Move }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const cancel = useMoveMutation("move.cancel", {
    onSuccess: () => {
      setOpen(false);
      void client.invalidateQueries({ queryKey: moveKey("move.list") });
    },
  });
  if (isOver(move)) return null;
  return (
    <div className="flex items-center gap-3">
      <Button variant="ghost" className="!text-error-ink" onClick={() => setOpen(true)}>
        Cancel the move
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Cancel the move?"
        confirmLabel="Cancel the move"
        cancelLabel="Keep it"
        danger
        pending={cancel.isPending}
        error={cancel.error}
        onConfirm={() => cancel.mutate({ moveId: move.id })}
      >
        <p>Nothing changes here. The other machine deletes its copy and goes back to a fresh install.</p>
      </ConfirmDialog>
    </div>
  );
}
