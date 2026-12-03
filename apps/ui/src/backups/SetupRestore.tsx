import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link } from "react-router";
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
import { setupRestoreCall } from "./api";
import { progressWords, restoredWords, spacesWords } from "./format";
import { pointWhen } from "./Restore";
import { TargetFields } from "./TargetForm";
import {
  SETUP_RESTORE_PATH,
  type SetupRestoreCatalogue,
  type SetupRestoreOpenInput,
  type SetupRestoreStatus,
} from "./types";

const POLL_MS = 2000;

type Step = "target" | "key" | "point" | "restoring";

const STEPS: { id: Step; label: string }[] = [
  { id: "target", label: "Where the backups are" },
  { id: "key", label: "Recovery key" },
  { id: "point", label: "Restore point" },
  { id: "restoring", label: "Restoring" },
];

export { restoredWords };

/** Link to this page, beside making an owner (screens.md section 3). */
export function RestoreFromBackupLink() {
  return (
    <Rise>
      <Link
        to="/setup/restore"
        className="rounded-xs px-1 text-ui text-ink-subtle underline underline-offset-2"
      >
        Moving from another machine? Restore from a backup instead.
      </Link>
    </Rise>
  );
}

/**
 * `/setup/restore` (section 7.4): "Restore from a backup" on a machine with nothing on it yet. Where the backups are
 * and the keys to read them, then the recovery key (or the repository password), then which organization and
 * restore point, then the restore with its real progress. Done, the machine is that organization, with every
 * space's jobs and automations paused.
 */
export function SetupRestorePage() {
  const api = useApi();
  const setup = useQuery({
    queryKey: ["setup-status"],
    queryFn: ({ signal }) => api.getJson<{ needsOwner: boolean } | null>("/api/v1/setup", signal),
    retry: false,
  });
  // A restore already going (a reload, or another tab) resumes on its progress.
  const existing = useQuery({
    queryKey: ["setup-restore"],
    queryFn: () => setupRestoreCall<SetupRestoreStatus>(api, SETUP_RESTORE_PATH),
    retry: false,
  });
  const [step, setStep] = useState<Step>("target");
  const resuming = existing.data && existing.data.state !== "idle";
  const shown: Step = resuming ? "restoring" : step;

  const progress: ProgressStep[] = STEPS.map((s, i) => {
    const at = STEPS.findIndex((x) => x.id === shown);
    return { id: s.id, label: s.label, state: i < at ? "done" : i === at ? "current" : "todo" };
  });

  return (
    <OnboardingShell
      width="md"
      brand={{
        headline: "Bring your organization back.",
        text: "Everything from a backup, onto this machine: spaces, files, people and settings.",
      }}
      steps={<StepList steps={progress} />}
      progress={<StepProgress steps={progress} />}
    >
      {setup.isPending || existing.isPending ? (
        <div role="status" aria-busy="true" aria-label="Loading" className="flex flex-col gap-4">
          <span className="skeleton h-9 w-2/3" />
          <span className="skeleton h-5 w-full" />
        </div>
      ) : setup.data && !setup.data.needsOwner && !resuming ? (
        <>
          <StepHeading title="This TurnPanel is set up already" />
          <OutcomeBlock tone="info" title="A backup restores only onto a machine with nothing on it">
            To bring back files or a space, open Settings, Backups in this organization. To restore
            everything, start TurnPanel on a new machine, or with an empty data folder.
          </OutcomeBlock>
          <StepFooter
            primary={
              <Link to="/" className={buttonLinkClass("primary")}>
                Open TurnPanel
              </Link>
            }
          />
        </>
      ) : (
        <Flow step={shown} onStep={setStep} resumed={resuming ? existing.data : undefined} />
      )}
    </OnboardingShell>
  );
}

function Flow({
  step,
  onStep,
  resumed,
}: {
  step: Step;
  onStep: (s: Step) => void;
  resumed: SetupRestoreStatus | undefined;
}) {
  const api = useApi();
  const [target, setTarget] = useState({
    endpoint: "",
    region: "",
    bucket: "",
    prefix: "",
    pathStyle: false,
    accessKeyId: "",
    secretAccessKey: "",
  });
  const [keyKind, setKeyKind] = useState<"recovery" | "password">("recovery");
  const [key, setKey] = useState("");
  const [catalogue, setCatalogue] = useState<SetupRestoreCatalogue | null>(null);
  const [org, setOrg] = useState("");
  const [point, setPoint] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState<SetupRestoreStatus | null>(resumed ?? null);

  const open = async () => {
    setPending(true);
    setError(null);
    const t = (s: string) => (s.trim() ? s.trim() : undefined);
    const body: SetupRestoreOpenInput = {
      endpoint: target.endpoint.trim(),
      bucket: target.bucket.trim(),
      accessKeyId: target.accessKeyId.trim(),
      secretAccessKey: target.secretAccessKey,
      pathStyle: target.pathStyle,
      ...(t(target.region) ? { region: t(target.region) } : {}),
      ...(t(target.prefix) ? { prefix: t(target.prefix) } : {}),
      ...(keyKind === "recovery" ? { recoveryKey: key.trim().replace(/\s+/g, " ") } : { password: key }),
    };
    try {
      const c = await setupRestoreCall<SetupRestoreCatalogue>(api, `${SETUP_RESTORE_PATH}/open`, body);
      setCatalogue(c);
      const first = c.organizations[0];
      setOrg(first?.id ?? "");
      setPoint(first?.restorePoints.find((p) => p.status === "ok")?.id ?? first?.restorePoints[0]?.id ?? "");
      onStep("point");
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "The backups couldn't be opened. Check the details and try again.",
      );
    } finally {
      setPending(false);
    }
  };

  const start = async () => {
    if (!catalogue) return;
    setPending(true);
    setError(null);
    try {
      const s = await setupRestoreCall<SetupRestoreStatus>(api, `${SETUP_RESTORE_PATH}/start`, {
        openId: catalogue.openId,
        organizationId: org,
        snapshotId: point,
      });
      setStarted(s);
      onStep("restoring");
    } catch (e) {
      setError(e instanceof Error ? e.message : "The restore didn't start. Try again.");
    } finally {
      setPending(false);
    }
  };

  const errorLine = (
    // Reserved line: an error appears without moving the buttons.
    <p role="alert" className="min-h-10 text-ui text-error-ink">
      {error}
    </p>
  );

  if (step === "target")
    return (
      <>
        <StepHeading
          key="target"
          title="Restore from a backup"
          intro="Where the backups are, and the keys TurnPanel used to reach them."
        />
        <Rise>
          <form
            id="restore-target"
            onSubmit={(e) => {
              e.preventDefault();
              setError(null);
              onStep("key");
            }}
          >
            <TargetFields
              withName={false}
              draft={target}
              onChange={(p) => setTarget((d) => ({ ...d, ...p }))}
            />
          </form>
        </Rise>
        <StepFooter
          secondary={
            <Link to="/setup" className={buttonLinkClass("ghost")}>
              Set up a new organization instead
            </Link>
          }
          primary={
            <Button type="submit" form="restore-target" variant="primary">
              Continue
            </Button>
          }
        />
      </>
    );

  if (step === "key")
    return (
      <>
        <StepHeading
          key="key"
          title="Your recovery key"
          intro="The 24 words TurnPanel showed when this place was added, or the repository's password."
        />
        <Rise className="flex flex-col gap-4">
          <RadioGroup
            label="What you have"
            variant="segmented"
            value={keyKind}
            onValueChange={(v) => {
              setKeyKind(v);
              setKey("");
            }}
            options={[
              { value: "recovery", label: "Recovery key" },
              { value: "password", label: "Password" },
            ]}
            className="self-start"
          />
          <form
            id="restore-key"
            onSubmit={(e) => {
              e.preventDefault();
              void open();
            }}
          >
            {keyKind === "recovery" ? (
              <Labeled label="Recovery key" hint="The words in order, with spaces between them.">
                <textarea
                  required
                  rows={4}
                  spellCheck={false}
                  autoComplete="off"
                  className={`${field} h-auto py-2 font-mono`}
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                />
              </Labeled>
            ) : (
              <Labeled label="Repository password">
                <input
                  required
                  type="password"
                  autoComplete="off"
                  className={`${field} font-mono`}
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                />
              </Labeled>
            )}
          </form>
          {errorLine}
        </Rise>
        <StepFooter
          onBack={() => onStep("target")}
          primary={
            <Button type="submit" form="restore-key" variant="primary" disabled={pending || !key.trim()}>
              {pending ? "Opening the backups" : "Open the backups"}
            </Button>
          }
        />
      </>
    );

  if (step === "point" && catalogue) {
    const organization = catalogue.organizations.find((o) => o.id === org);
    return (
      <>
        <StepHeading
          key="point"
          title="Choose a restore point"
          intro="Everything comes back as it was at that moment."
        />
        <Rise className="flex flex-col gap-4">
          {catalogue.organizations.length === 0 ? (
            <OutcomeBlock tone="warning" title="There are no backups here">
              The keys opened this place, but it holds no TurnPanel backups. Check the bucket and folder.
            </OutcomeBlock>
          ) : null}
          {catalogue.organizations.length > 1 ? (
            <RadioGroup
              label="Organization"
              value={org}
              onValueChange={(v) => {
                setOrg(v);
                const o = catalogue.organizations.find((x) => x.id === v);
                setPoint(o?.restorePoints[0]?.id ?? "");
              }}
              options={catalogue.organizations.map((o) => ({
                value: o.id,
                label: o.name,
                hint: `${o.restorePoints.length} restore points`,
              }))}
            />
          ) : organization ? (
            <p className="text-ui text-ink-muted">
              Organization: <span className="font-medium text-ink">{organization.name}</span>
            </p>
          ) : null}
          {organization ? (
            <RadioGroup
              label="Restore point"
              value={point}
              onValueChange={setPoint}
              options={organization.restorePoints.map((p) => ({
                value: p.id,
                label: pointWhen(p.at),
                hint: [
                  formatBytes(p.bytesTotal),
                  spacesWords(p.spaces),
                  p.verifiedAt ? "Verified" : null,
                  p.status === "partial" ? "Partial" : null,
                ]
                  .filter(Boolean)
                  .join(" · "),
                disabled: p.status === "failed",
              }))}
            />
          ) : null}
          {errorLine}
        </Rise>
        <StepFooter
          onBack={() => onStep("key")}
          primary={
            <Button variant="primary" disabled={pending || !point} onClick={() => void start()}>
              {pending ? "Starting" : "Restore this organization"}
            </Button>
          }
        />
      </>
    );
  }

  return <Restoring initial={started} />;
}

function Restoring({ initial }: { initial: SetupRestoreStatus | null }) {
  const api = useApi();
  const status = useQuery({
    queryKey: ["setup-restore"],
    queryFn: () => setupRestoreCall<SetupRestoreStatus>(api, SETUP_RESTORE_PATH),
    retry: false,
    ...(initial ? { initialData: initial } : {}),
    refetchInterval: (q) => (q.state.data?.state === "running" ? POLL_MS : false),
  });
  const s = status.data;
  // The heading follows what is true now; it takes focus once, when the page arrives.
  const [title, setTitle] = useState("Restoring your organization");
  useEffect(() => {
    if (s?.state === "done") setTitle("Your organization is back");
    else if (s?.state === "failed") setTitle("The restore didn't finish");
  }, [s?.state]);
  return (
    <>
      <StepHeading
        key="restoring"
        title={title}
        intro={s?.organizationName ? `${s.organizationName}, onto this machine.` : undefined}
      />
      <Rise className="flex flex-col gap-4">
        {s?.state === "done" ? (
          <OutcomeBlock tone="success" title={`${s.organizationName ?? "The organization"} is restored`}>
            {s.restoredFrom ? restoredWords(s.restoredFrom) : "Start jobs and automations when you're ready."}
          </OutcomeBlock>
        ) : s?.state === "failed" ? (
          <OutcomeBlock tone="danger" title="Nothing was started">
            {s.error ?? "The restore stopped. The data folder was left empty, so you can try again."}
          </OutcomeBlock>
        ) : (
          <section aria-label="Restore progress" className="flex flex-col gap-2 rounded-md bg-well px-4 py-3">
            <p className="text-ui font-medium text-ink">{s?.phase ?? "Starting"}</p>
            <Meter
              label="Restore progress"
              value={s?.bytesDone ?? 0}
              max={s?.bytesTotal ?? Math.max(1, s?.bytesDone ?? 1)}
              warn={false}
            />
            <p className="min-h-5 font-mono text-micro text-ink-muted" aria-live="polite">
              {s ? progressWords({ ...s, filesTotal: null }) : ""}
            </p>
          </section>
        )}
        {status.isError ? (
          <p role="alert" className="text-ui text-error-ink">
            {status.error instanceof Error ? status.error.message : "Can't read how the restore is going."}
          </p>
        ) : null}
      </Rise>
      <StepFooter
        primary={
          s?.state === "done" ? (
            <Button variant="primary" onClick={() => window.location.assign("/")}>
              Open TurnPanel
            </Button>
          ) : s?.state === "failed" ? (
            <Button variant="primary" onClick={() => window.location.assign("/setup/restore")}>
              Try again
            </Button>
          ) : (
            <Button variant="primary" disabled>
              Restoring
            </Button>
          )
        }
      />
    </>
  );
}
