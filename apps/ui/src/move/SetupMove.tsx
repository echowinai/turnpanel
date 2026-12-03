import { CheckCircleIcon } from "@heroicons/react/24/outline";
import { useQuery } from "@tanstack/react-query";
import type { moveTools } from "@turnpanel/api";
import { useEffect, useId, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useApi } from "../api/hooks";
import { Button, field } from "../design/button";
import { formatBytes } from "../design/format";
import { Labeled, Meter, RadioGroup } from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import {
  OnboardingShell,
  OutcomeBlock,
  type ProgressStep,
  Rise,
  StepFooter,
  StepHeading,
  StepList,
  StepProgress,
} from "../design/onboarding";
import { setupMoveCall } from "./api";
import { copyWords, moveErrorWords } from "./format";
import { SETUP_MOVE_PATH, type SetupMoveOpened, type SetupMoveStatus } from "./types";

const POLL_MS = 2000;
export const SETUP_MOVE_ROUTE = "/setup/move";

type Step = "code" | "check" | "copying" | "done";

const STEPS: { id: Step; label: string }[] = [
  { id: "code", label: "Move code" },
  { id: "check", label: "Check the words" },
  { id: "copying", label: "Copying" },
  { id: "done", label: "Switched" },
];

/** Link to this page, beside making an owner and restoring from a backup (migration.md section 11.1). */
export function MoveFromAnotherLink() {
  const [params] = useSearchParams();
  const token = params.get("token");
  return (
    <Rise>
      <Link
        to={`${SETUP_MOVE_ROUTE}${token ? `?token=${encodeURIComponent(token)}` : ""}`}
        className="rounded-xs px-1 text-ui text-ink-subtle underline underline-offset-2"
      >
        Move from another TurnPanel
      </Link>
    </Rise>
  );
}

/**
 * `/setup/move` (migration.md section 11.1): "Move from another TurnPanel" on a fresh install. The move code made on
 * the other machine (or its file), then the organization it opens and the six words both machines show, then the
 * copy's progress while the other machine keeps running, then the switch, after which this machine is that
 * organization and its sign-in page opens.
 */
export function SetupMovePage() {
  const api = useApi();
  const setup = useQuery({
    queryKey: ["move-eligibility"],
    queryFn: ({ signal }) =>
      api.getJson<moveTools.SetupMoveEligibility>(`${SETUP_MOVE_PATH}/eligibility`, signal),
    retry: false,
  });
  // A move already going (a reload, or another tab) resumes on its progress.
  const existing = useQuery({
    queryKey: ["setup-move"],
    queryFn: () => setupMoveCall<SetupMoveStatus>(api, SETUP_MOVE_PATH),
    retry: false,
  });
  const [step, setStep] = useState<Step>("code");
  const [opened, setOpened] = useState<SetupMoveOpened | null>(null);
  const resuming = existing.data && existing.data.state !== "none" && existing.data.state !== "cancelled";
  // A reload before the words were confirmed shows them again, from the status (it carries them until then).
  const waiting = existing.data?.state === "waiting_confirmation" ? checkFromStatus(existing.data) : null;
  const check = opened ?? waiting;
  const shown: Step = step === "code" && resuming ? (waiting ? "check" : "copying") : step;

  const progress: ProgressStep[] = STEPS.map((s, i) => {
    const at = STEPS.findIndex((x) => x.id === shown);
    return { id: s.id, label: s.label, state: i < at ? "done" : i === at ? "current" : "todo" };
  });

  return (
    <OnboardingShell
      width="md"
      brand={{
        headline: "Bring your organization here.",
        text: "Move spaces, files and settings here. With a code, the source keeps running until the switch. With a file, it paused when the file was made.",
      }}
      steps={<StepList steps={progress} />}
      progress={<StepProgress steps={progress} />}
    >
      {setup.isPending || existing.isPending ? (
        <div role="status" aria-busy="true" aria-label="Loading" className="flex flex-col gap-4">
          <span className="skeleton h-9 w-2/3" />
          <span className="skeleton h-5 w-full" />
        </div>
      ) : setup.isError || existing.isError ? (
        <OutcomeBlock tone="danger" title="Can't check this installation">
          {moveErrorWords(setup.error ?? existing.error)} Reload to try again. Nothing has been imported.
        </OutcomeBlock>
      ) : setup.data && !setup.data.eligible && !resuming ? (
        <>
          <StepHeading title="This TurnPanel is set up already" />
          <OutcomeBlock tone="info" title="A move only goes to a fresh install">
            {setup.data.reason} A move never merges organizations or replaces existing work. Keep this
            installation and receive on a separate fresh installation of TurnPanel, or a new Cloud instance.
            You do not need to delete any data.
          </OutcomeBlock>
          <StepFooter
            primary={
              <Link to="/" className={buttonLinkClass("primary")}>
                Open TurnPanel
              </Link>
            }
          />
        </>
      ) : shown === "code" ? (
        <CodeStep
          personal={setup.data?.personal ?? false}
          cancelled={existing.data?.state === "cancelled" ? existing.data : null}
          onOpened={(o) => {
            setOpened(o);
            setStep("check");
          }}
        />
      ) : shown === "check" && check ? (
        <CheckStep
          opened={check}
          personal={setup.data?.personal ?? false}
          onNext={() => setStep("copying")}
        />
      ) : (
        <Copying
          personal={setup.data?.personal ?? false}
          initial={resuming ? existing.data : undefined}
          onDone={() => setStep("done")}
        />
      )}
    </OnboardingShell>
  );
}

/** The code box, or a file with its code (section 4.3). */
function CodeStep({
  cancelled,
  personal,
  onOpened,
}: {
  cancelled: SetupMoveStatus | null;
  personal: boolean;
  onOpened: (o: SetupMoveOpened) => void;
}) {
  const api = useApi();
  const codeId = useId();
  const fileId = useId();
  const [how, setHow] = useState<"code" | "file">("code");
  const [code, setCode] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [pending, setPending] = useState(false);
  const [sent, setSent] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const reading = useQuery({
    queryKey: ["move-file-reading"],
    queryFn: () => setupMoveCall<SetupMoveStatus>(api, SETUP_MOVE_PATH),
    enabled: pending && how === "file",
    refetchInterval: pending && how === "file" ? POLL_MS : false,
  });

  const open = async () => {
    setPending(true);
    setError(null);
    try {
      const trimmed = code.trim().replace(/\s+/g, "");
      const o =
        how === "file" && file
          ? await uploadMoveFile(trimmed, file, setSent)
          : await setupMoveCall<SetupMoveOpened>(api, `${SETUP_MOVE_PATH}/open`, { code: trimmed });
      onOpened(o);
    } catch (e) {
      setError(moveErrorWords(e));
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <StepHeading
        key="code"
        title="Move from another TurnPanel"
        intro="On the other machine, open Settings, Move or import, and get a move code."
      />
      <Rise className="flex flex-col gap-4">
        <OutcomeBlock tone="info" title="Before you import">
          This replaces only an empty installation's setup account and preferences. Move files (.tpmove) are
          not backups; use Restore from a backup for backup restore points. Keep the corresponding move code:
          it is required to decrypt the file.
          {personal
            ? " Personal accepts one owner only, who becomes the local person on this computer without sign-in. Teams and invitations must stay on Server or Cloud. Container spaces cannot become local spaces or virtual machines automatically."
            : " People and permissions are preserved. Everyone signs in again after the move; Cloud account sign-in may need reconnecting on a self-hosted server."}{" "}
          If a sandbox cannot run here, use a compatible destination or migrate that space on the source
          first. Shared host folders must be moved into a space on the source before receiving; host paths are
          never silently remapped. With a code, confirm the phrase on the source, then choose when to switch
          there. With a file, the source is already paused; if import fails or you cancel, use Undo on the
          source to resume it. Reload this page after an interruption to continue checking progress.
        </OutcomeBlock>
        {cancelled ? (
          <OutcomeBlock tone="info" title="The move was cancelled">
            {cancelled.source
              ? `It was cancelled on ${cancelled.source}.`
              : "It was cancelled on the other machine."}{" "}
            This machine is a fresh install again, so you can start another.
          </OutcomeBlock>
        ) : null}
        <RadioGroup
          label="What you have"
          variant="segmented"
          value={how}
          onValueChange={setHow}
          options={[
            { value: "code", label: "A move code" },
            { value: "file", label: "A move file" },
          ]}
          className="self-start"
        />
        <form
          id="move-code"
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void open();
          }}
        >
          <Labeled
            label="Move code"
            hint={
              how === "file"
                ? "The corresponding move code is required to decrypt this .tpmove file."
                : "It starts with tpmove1."
            }
          >
            <textarea
              id={codeId}
              required
              rows={3}
              spellCheck={false}
              autoComplete="off"
              className={`${field} h-auto break-all py-2 font-mono text-micro`}
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </Labeled>
          {how === "file" ? (
            <Labeled label="Move file" hint="The .tpmove file you downloaded on the other machine.">
              <input
                id={fileId}
                type="file"
                accept=".tpmove"
                required
                className="text-ui text-ink file:mr-3 file:rounded-sm file:border-0 file:bg-well file:px-3 file:py-1.5 file:text-ui file:text-ink"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              />
            </Labeled>
          ) : null}
        </form>
        {pending && how === "file" && file ? (
          <section aria-label="File import progress" className="flex flex-col gap-2">
            <Meter label="Upload progress" value={sent} max={Math.max(1, file.size)} warn={false} />
            <p className="text-ui text-ink-muted" role="status">
              {sent < file.size
                ? "Uploading the encrypted file"
                : (reading.data?.phase ?? "Checking and decrypting the file")}
            </p>
            {reading.data?.transport === "file" ? (
              <Meter
                label="Decryption progress"
                value={reading.data.bytesDone}
                max={Math.max(1, reading.data.bytesTotal)}
                warn={false}
              />
            ) : null}
          </section>
        ) : null}
        <p role="alert" className="min-h-10 text-ui text-error-ink">
          {error}
        </p>
      </Rise>
      <StepFooter
        secondary={
          <Link to="/setup" className={buttonLinkClass("ghost")}>
            Set up a new organization instead
          </Link>
        }
        primary={
          <Button
            type="submit"
            form="move-code"
            variant="primary"
            disabled={pending || !code.trim() || (how === "file" && !file)}
          >
            {pending ? (how === "file" ? "Reading the file" : "Reaching the other machine") : "Continue"}
          </Button>
        }
      />
    </>
  );
}

/**
 * Stream the file as the body; credentials stay in headers rather than URLs.
 */
async function uploadMoveFile(
  code: string,
  file: File,
  onSent: (n: number) => void,
): Promise<SetupMoveOpened> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const token = new URLSearchParams(window.location.search).get("token");
    xhr.open("POST", `${SETUP_MOVE_PATH}/open-file`);
    xhr.setRequestHeader("x-turnpanel-move-code", code);
    if (token) xhr.setRequestHeader("x-turnpanel-setup-token", token);
    xhr.withCredentials = true;
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = (e) => onSent(e.loaded);
    xhr.onload = () => {
      try {
        const body = JSON.parse(xhr.responseText || "{}");
        if (xhr.status >= 200 && xhr.status < 300) resolve(body as SetupMoveOpened);
        else
          reject(new Error(body?.error?.message ?? "The file couldn't be read. Check it's the right one."));
      } catch {
        reject(new Error("The file couldn't be read. Check it's the right one."));
      }
    };
    xhr.onerror = () => reject(new Error("Can't reach TurnPanel. Check that it's running, then try again."));
    xhr.send(file);
  });
}

/** What the code opened, and the six words to confirm on the other machine (section 3.3). */
/** What the check step shows: what the code opened, or after a reload the same from the status. */
type CheckWords = Pick<SetupMoveOpened, "organization" | "source" | "checkPhrase" | "sizeBytes"> & {
  transport?: SetupMoveOpened["transport"];
  spaces?: SetupMoveOpened["spaces"];
};

function checkFromStatus(s: SetupMoveStatus): CheckWords | null {
  if ((!s.checkPhrase && s.transport !== "file") || !s.organization || (!s.source && s.transport !== "file"))
    return null;
  return {
    organization: s.organization,
    source: s.source || "the source named in your Move file",
    checkPhrase: s.checkPhrase ?? "",
    transport: s.transport,
    spaces: s.spaces,
    sizeBytes: s.bytesTotal,
  };
}

function CheckStep({
  opened,
  personal,
  onNext,
}: {
  opened: CheckWords;
  personal: boolean;
  onNext: () => void;
}) {
  const api = useApi();
  const [abandoning, setAbandoning] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const file = opened.transport === "file";
  // The copy starts once the words are confirmed on the other machine; this page moves on when it sees that.
  const status = useQuery({
    queryKey: ["setup-move"],
    queryFn: () => setupMoveCall<SetupMoveStatus>(api, SETUP_MOVE_PATH),
    retry: false,
    refetchInterval: POLL_MS,
  });
  useEffect(() => {
    const s = status.data?.state;
    if (s && s !== "waiting_confirmation" && s !== "none") onNext();
  }, [status.data?.state, onNext]);
  const notStarting = (opened.spaces ?? []).filter((s) => !s.startsOnTarget);
  const words = opened.checkPhrase.split(/\s+/);
  return (
    <>
      <StepHeading
        key="check"
        title={`Moving ${opened.organization.name} here`}
        intro={
          opened.sizeBytes
            ? `From ${opened.source}, ${formatBytes(opened.sizeBytes)}.`
            : `From ${opened.source}.`
        }
      />
      <Rise className="flex flex-col gap-4">
        {file ? (
          <OutcomeBlock tone="info" title="Ready to import this Move file">
            Check the source above before continuing. No phrase confirmation is needed for a file.
            {personal
              ? " The source owner becomes your local person without sign-in. No other accounts are merged."
              : " People keep their accounts and permissions and sign in again here."}{" "}
            The source paused when it made the file. To cancel, stop here and use Undo on the source.
          </OutcomeBlock>
        ) : (
          <section aria-label="Check words" className="flex flex-col gap-3 rounded-md bg-well px-4 py-4">
            <p className="text-ui text-ink">
              Confirm on <span className="font-mono">{opened.source}</span> that it shows these words:
            </p>
            <ol className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {words.map((w, i) => (
                <li
                  key={`${i}-${w}`}
                  className="flex items-baseline gap-2 rounded-sm bg-sheet px-3 py-2 font-mono text-h3 text-ink"
                >
                  <span className="text-micro text-ink-subtle">{i + 1}</span>
                  {w}
                </li>
              ))}
            </ol>
            <p className="text-micro text-ink-subtle" aria-live="polite">
              Waiting for the words to be confirmed there. The copy starts then.
            </p>
          </section>
        )}
        {error || status.isError ? (
          <p role="alert" className="text-ui text-error-ink">
            {error ?? moveErrorWords(status.error)}
          </p>
        ) : null}
        {notStarting.length > 0 ? (
          <OutcomeBlock tone="warning" title="Some spaces won't start here">
            {notStarting.map((s) => s.name).join(", ")} need a sandbox this machine cannot run. Their files
            and access boundaries are preserved. Use a compatible destination, or stop and migrate these
            spaces on the source before moving.
          </OutcomeBlock>
        ) : null}
      </Rise>
      <StepFooter
        secondary={
          <Button
            variant="ghost"
            disabled={abandoning}
            onClick={() => void abandon(api, setAbandoning, setError)}
          >
            Stop and start over
          </Button>
        }
        primary={
          file ? (
            <Button
              variant="primary"
              disabled={importing || notStarting.length > 0}
              onClick={async () => {
                setImporting(true);
                setError(null);
                try {
                  await setupMoveCall(api, `${SETUP_MOVE_PATH}/import-file`, {});
                  onNext();
                } catch (e) {
                  setError(moveErrorWords(e));
                } finally {
                  setImporting(false);
                }
              }}
            >
              {importing ? "Importing" : "Import this move"}
            </Button>
          ) : (
            <Button variant="primary" disabled>
              Waiting for the other machine
            </Button>
          )
        }
      />
    </>
  );
}

async function abandon(
  api: ReturnType<typeof useApi>,
  setPending: (b: boolean) => void,
  onError: (message: string) => void,
) {
  setPending(true);
  try {
    await setupMoveCall(api, `${SETUP_MOVE_PATH}/abandon`, {});
  } catch (e) {
    onError(moveErrorWords(e));
    return;
  } finally {
    setPending(false);
  }
  const token = new URLSearchParams(window.location.search).get("token");
  window.location.assign(`${SETUP_MOVE_ROUTE}${token ? `?token=${encodeURIComponent(token)}` : ""}`);
}

/** The copy, the wait for the switch, the switch, then this machine is the organization (sections 5 and 6). */
function Copying({
  initial,
  personal,
  onDone,
}: {
  initial: SetupMoveStatus | undefined;
  personal: boolean;
  onDone: () => void;
}) {
  const api = useApi();
  const [abandoning, setAbandoning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = useQuery({
    queryKey: ["setup-move"],
    queryFn: () => setupMoveCall<SetupMoveStatus>(api, SETUP_MOVE_PATH),
    retry: false,
    ...(initial ? { initialData: initial } : {}),
    refetchInterval: (q) => {
      const s = q.state.data?.state;
      return s === "switched" ||
        s === "finished" ||
        s === "failed" ||
        s === "rolled_back" ||
        s === "cancelled"
        ? false
        : POLL_MS;
    },
  });
  const s = status.data;
  useEffect(() => {
    if (s?.state === "switched" || s?.state === "finished") onDone();
  }, [s?.state, onDone]);
  const org = s?.organization?.name ?? "The organization";
  const title =
    s?.state === "switched" || s?.state === "finished"
      ? `${org} runs here now`
      : s?.state === "switching"
        ? "Switching to this machine"
        : s?.state === "ready"
          ? "Ready: the switch happens on the other machine"
          : s?.state === "cancelled"
            ? "The move was cancelled"
            : s?.state === "failed" || s?.state === "rolled_back"
              ? "The move didn't finish"
              : `Copying ${org}`;
  return (
    <>
      <StepHeading key={title} title={title} intro={s?.source ? `From ${s.source}.` : undefined} />
      <Rise className="flex flex-col gap-4">
        {s?.state === "switched" || s?.state === "finished" ? (
          <OutcomeBlock tone="success" title={`${org} is on this machine`}>
            {personal
              ? "Open TurnPanel on this computer to continue as the source owner without sign-in."
              : "Everyone signs in here now, with the same accounts."}{" "}
            Check the settings that belong to a machine, such as HTTPS, in Settings.
            {!personal ? (
              <>
                {" "}
                If you signed in with TurnPanel on TurnPanel Cloud, run{" "}
                <code className="font-mono">turnpanel move owner-link</code> on this machine for a one-time
                sign-in link, then connect your TurnPanel account in Settings.
              </>
            ) : null}
          </OutcomeBlock>
        ) : s?.state === "cancelled" ? (
          <OutcomeBlock tone="info" title="Nothing was kept">
            {s.source ? `It was cancelled on ${s.source}.` : "It was cancelled on the other machine."} This
            machine is a fresh install again.
          </OutcomeBlock>
        ) : s?.state === "failed" || s?.state === "rolled_back" ? (
          <OutcomeBlock
            tone="danger"
            title={
              s.transport === "file"
                ? "The file import did not finish"
                : "The organization still runs on the other machine"
            }
          >
            {s.error ?? "The move stopped. Start a new move from the other machine."}
            {s.transport === "file"
              ? " The source paused when it made the file. Use Undo there to resume it before starting a new move."
              : " Keep using the source. Stop this attempt here before starting again."}
          </OutcomeBlock>
        ) : s?.state === "switching" ? (
          <section aria-label="Switch progress" className="flex flex-col gap-2 rounded-md bg-well px-4 py-3">
            <p className="text-ui font-medium text-ink">{s.phase ?? "Starting the organization here"}</p>
            <p className="text-micro text-ink-muted">
              A few minutes. The other machine pauses everything, sends the last changes, and this one starts.
            </p>
          </section>
        ) : (
          <section aria-label="Copy progress" className="flex flex-col gap-2 rounded-md bg-well px-4 py-3">
            <p className="text-ui font-medium text-ink">
              {s?.state === "ready" ? (
                <span className="inline-flex items-center gap-2">
                  <CheckCircleIcon aria-hidden="true" className="size-5 text-accent-deep" />
                  Copied, and kept up to date until the switch
                </span>
              ) : (
                (s?.phase ?? "Starting")
              )}
            </p>
            <Meter
              label="Copy progress"
              value={s?.bytesDone ?? 0}
              max={Math.max(1, s?.bytesTotal ?? 1)}
              warn={false}
            />
            <p className="min-h-5 font-mono text-micro text-ink-muted" aria-live="polite">
              {s ? copyWords(s) : ""}
            </p>
          </section>
        )}
        {error ? (
          <p role="alert" className="text-ui text-error-ink">
            {error}
          </p>
        ) : null}
        {s?.error && !["failed", "rolled_back"].includes(s.state) ? (
          <p role="alert" className="text-ui text-error-ink">
            {s.error} Keep the source running. Check the connection and leave this page open to retry, or stop
            this move.
          </p>
        ) : null}
        {status.isError ? (
          <p role="alert" className="text-ui text-error-ink">
            {moveErrorWords(status.error)}
          </p>
        ) : null}
      </Rise>
      <StepFooter
        secondary={
          s && (s.state === "waiting_confirmation" || s.state === "seeding" || s.state === "ready") ? (
            <Button
              variant="ghost"
              disabled={abandoning}
              onClick={() => void abandon(api, setAbandoning, setError)}
            >
              Stop and start over
            </Button>
          ) : undefined
        }
        primary={
          s?.state === "switched" || s?.state === "finished" ? (
            <Button variant="primary" onClick={() => window.location.assign(personal ? "/" : "/sign-in")}>
              {personal ? "Open TurnPanel" : "Sign in"}
            </Button>
          ) : s?.state === "cancelled" || s?.state === "failed" || s?.state === "rolled_back" ? (
            <Button
              variant="primary"
              disabled={abandoning}
              onClick={() => void abandon(api, setAbandoning, setError)}
            >
              Start again
            </Button>
          ) : (
            <Button variant="primary" disabled>
              {s?.state === "switching" ? "Switching" : "Copying"}
            </Button>
          )
        }
      />
    </>
  );
}
