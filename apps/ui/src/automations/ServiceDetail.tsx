import {
  ArrowLeftIcon,
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  PlayIcon,
  StopIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { serviceTools } from "@turnpanel/api";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { useSession } from "../auth/session";
import { Button, field } from "../design/button";
import {
  Callout,
  ConfirmDialog,
  ErrorBlock,
  Group,
  Labeled,
  Outcome,
  Page,
  RowsSkeleton,
  Select,
  Switch,
} from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { StatusDot } from "../design/status-dot";
import { Time } from "../design/time";
import { useReviewTarget } from "../jobs/useReviewTarget";
import { useSpace } from "../spaces/SpaceLayout";
import { serviceSubline } from "./ServicesList";
import { actorWords, ReviewUpdate } from "./ServiceUpdateReview";
import {
  commandLine,
  draftOfService,
  type ServiceDraft,
  serviceChanges,
  serviceProblem,
  serviceStatus,
} from "./service-words";
import { useServicesLive } from "./services-live";

type View = serviceTools.ServiceView;
type LogLine = serviceTools.ServiceLogLine;

/** The most lines a live log view keeps. */
const MAX_LINES = 2000;

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-6">
      <h3 className="w-32 shrink-0 text-micro font-medium text-ink-subtle">{label}</h3>
      <div className="min-w-0 flex-1 text-ui text-ink">{children}</div>
    </div>
  );
}

/** The service's output as it comes: what it printed so far, then each line the stream brings. */
function LiveLogs({ s, spaceId }: { s: View; spaceId: string }) {
  const initial = useTool("services.logs", { id: s.id, lines: 300 }, { space: spaceId, staleTime: 0 });
  const [lines, setLines] = useState<LogLine[] | null>(null);
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (initial.data) setLines(initial.data.lines);
  }, [initial.data]);
  useServicesLive(spaceId, (id, more) => {
    if (id !== s.id) return;
    setLines((now) => [...(now ?? []), ...more].slice(-MAX_LINES));
  });
  useEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines, follow]);
  if (initial.isError) return <ErrorBlock error={initial.error} onRetry={() => void initial.refetch()} />;
  if (!lines) return <RowsSkeleton label="Loading logs" rows={4} />;
  return (
    <div className="flex flex-col gap-2">
      <div
        ref={box}
        role="log"
        aria-live="polite"
        aria-label={`${s.name} logs`}
        onScroll={(e) => {
          const el = e.currentTarget;
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
        }}
        className="h-80 overflow-auto rounded-sm bg-well p-3 font-mono text-micro leading-relaxed"
      >
        {lines.length === 0 ? (
          <p className="text-ink-subtle">Nothing printed yet.</p>
        ) : (
          lines.map((l, i) => (
            <div
              key={i}
              className={`whitespace-pre-wrap break-words ${l.stream === "stderr" ? "text-error-ink" : l.stream === "system" ? "text-ink-subtle italic" : "text-ink"}`}
            >
              {l.text || " "}
            </div>
          ))
        )}
      </div>
      <p className="text-micro text-ink-subtle">
        {initial.data?.truncated ? "Older lines are in its log files. " : ""}
        Secret values are hidden. TurnPanel's own lines are in italics.
      </p>
    </div>
  );
}

const POLICY_OPTIONS = [
  { value: "on_failure", label: "When it fails", hint: "Not after a clean exit" },
  { value: "always", label: "Always", hint: "Whatever the exit" },
  { value: "never", label: "Never" },
] as const;
const HEALTH_OPTIONS = [
  { value: "", label: "None" },
  { value: "http", label: "HTTP address" },
  { value: "tcp", label: "TCP port" },
  { value: "command", label: "Command" },
] as const;
const SIGNALS = ["SIGTERM", "SIGINT", "SIGQUIT", "SIGHUP", "SIGUSR1", "SIGUSR2"] as const;

function Settings({ s, spaceId, editable }: { s: View; spaceId: string; editable: boolean }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [draft, setDraft] = useState<ServiceDraft>(() => draftOfService(s.definition));
  const [saved, setSaved] = useState<string | null>(null);
  // Changes made elsewhere (an agent, another person) show here when nothing is being edited.
  const base = JSON.stringify(draftOfService(s.definition));
  const [baseSeen, setBaseSeen] = useState(base);
  if (base !== baseSeen) {
    setBaseSeen(base);
    if (JSON.stringify(draft) === baseSeen) setDraft(draftOfService(s.definition));
  }
  const update = useToolMutation("services.update", {
    space: spaceId,
    onSuccess: (out) => {
      void client.invalidateQueries({ queryKey: toolKey("services.list", spaceId) });
      void client.invalidateQueries({ queryKey: toolKey("services.get", spaceId) });
      setDraft(draftOfService(out.service.definition));
      setSaved(out.restarted ? "Saved, and restarted so the change takes effect." : "Saved.");
      if (out.service.id === s.id && out.service.name !== s.name)
        navigate(`/spaces/${spaceId}/automations/services/${s.id}`, { replace: true });
    },
  });
  const set = <K extends keyof ServiceDraft>(key: K, value: ServiceDraft[K]) => {
    setSaved(null);
    setDraft((d) => ({ ...d, [key]: value }));
  };
  const problem = serviceProblem(draft);
  const changes = serviceChanges(s.definition, draft);
  const dirty = Object.keys(changes).length > 0;
  const input = (key: keyof ServiceDraft, label: string, hint?: string, mono = false) => (
    <Labeled label={label} hint={hint}>
      <input
        className={`${field} ${mono ? "font-mono" : ""}`}
        value={draft[key] as string}
        disabled={!editable}
        onChange={(e) => set(key, e.target.value as never)}
      />
    </Labeled>
  );

  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problem && dirty) update.mutate({ id: s.id, changes });
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {input(
          "name",
          "Name",
          `Lowercase letters, digits and dashes. ${serviceTools.SERVICE_NAME.test(draft.name) ? "" : "Not valid yet."}`,
        )}
        {input("description", "Description")}
      </div>
      <Labeled label="Command" hint="Run with /bin/sh -c, as the service's user.">
        <textarea
          className={`${field} min-h-20 py-2 font-mono`}
          value={draft.command}
          disabled={!editable}
          onChange={(e) => set("command", e.target.value)}
        />
      </Labeled>
      <div className="grid gap-4 sm:grid-cols-2">
        {input("cwd", "Folder", "Where it starts; /work when empty.", true)}
        {input("port", "Port", "Where it listens in the space, for its preview.")}
      </div>
      <Labeled
        label="Environment"
        hint="One NAME=value per line. ${NAME} fills in the space's variable or secret of that name."
      >
        <textarea
          className={`${field} min-h-20 py-2 font-mono`}
          value={draft.env}
          disabled={!editable}
          onChange={(e) => set("env", e.target.value)}
        />
      </Labeled>
      <div className="flex items-center justify-between gap-4">
        <span className="flex flex-col">
          <span className="text-ui font-medium text-ink">Start with the space</span>
          <span className="text-micro text-ink-subtle">
            Whenever the space starts or restarts, unless someone stopped it.
          </span>
        </span>
        <Switch
          label="Start with the space"
          checked={draft.startOnBoot}
          disabled={!editable}
          onCheckedChange={(v) => set("startOnBoot", v)}
        />
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <Labeled label="Restart">
          <Select
            label="Restart"
            value={draft.policy}
            disabled={!editable}
            options={POLICY_OPTIONS}
            onValueChange={(v) => set("policy", v as ServiceDraft["policy"])}
          />
        </Labeled>
        {input("maxRetries", "Retries in a row", "Then it is marked failed and you are told.")}
        {input("backoffSeconds", "First pause (seconds)", "Doubles with each retry.")}
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <Labeled label="Health check">
          <Select
            label="Health check"
            value={draft.healthType}
            disabled={!editable}
            options={HEALTH_OPTIONS}
            onValueChange={(v) => set("healthType", v as ServiceDraft["healthType"])}
          />
        </Labeled>
        {draft.healthType ? (
          <>
            {input(
              "healthTarget",
              draft.healthType === "http" ? "Address" : draft.healthType === "tcp" ? "Port" : "Command",
              draft.healthType === "http" ? "As the space sees it: http://127.0.0.1:3000/health" : undefined,
              true,
            )}
            {input("healthInterval", "Every (seconds)", "Failing checks restart it.")}
          </>
        ) : null}
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <Labeled label="Stop with">
          <Select
            label="Stop with"
            value={draft.stopSignal}
            disabled={!editable}
            options={SIGNALS.map((v) => ({ value: v, label: v }))}
            onValueChange={(v) => set("stopSignal", v as ServiceDraft["stopSignal"])}
          />
        </Labeled>
        {input("stopTimeout", "Then kill after (seconds)")}
        {input("memoryMiB", "Memory limit (MiB)", "Empty for none.")}
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        {input("dependsOn", "Starts after", "Services, comma separated.")}
        {input("logMaxKiB", "Log size (KiB)", "Per file; older files go.")}
      </div>
      {editable ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" variant="primary" disabled={!dirty || problem !== null || update.isPending}>
            Save
          </Button>
          {dirty ? (
            <Button variant="ghost" onClick={() => setDraft(draftOfService(s.definition))}>
              Discard changes
            </Button>
          ) : null}
          <span className="text-micro text-ink-subtle">
            {dirty && problem
              ? problem
              : (saved ??
                (dirty
                  ? "Changes to the command, folder, environment, limits or health check restart it."
                  : ""))}
          </span>
        </div>
      ) : null}
      <Outcome error={update.error} />
    </form>
  );
}

/** One service (services.md §8): its state, controls, live logs and settings. */
export function ServiceDetail() {
  const space = useSpace();
  const can = useCan(space);
  const me = useSession().data;
  const navigate = useNavigate();
  const client = useQueryClient();
  const { serviceId = "" } = useParams();
  const got = useTool(
    "services.get",
    { id: serviceId, lines: 0 },
    { space: space.id, refetchInterval: 10_000 },
  );
  useServicesLive(space.id);
  const authorization = got.data?.service.authorization;
  const consentTarget = useReviewTarget<HTMLDivElement>(
    "consent",
    authorization?.state === "pending" && authorization.personId === me?.id
      ? authorization.revision
      : undefined,
  );
  const [confirm, setConfirm] = useState(false);
  const [consentRevision, setConsentRevision] = useState<string>();
  const refresh = () => {
    void client.invalidateQueries({ queryKey: toolKey("services.get", space.id) });
    void client.invalidateQueries({ queryKey: toolKey("services.list", space.id) });
  };
  const consent = useToolMutation("services.consent", {
    space: space.id,
    onSuccess: () => {
      setConsentRevision(undefined);
      refresh();
    },
  });
  const start = useToolMutation("services.start", { space: space.id, onSuccess: refresh });
  const stop = useToolMutation("services.stop", { space: space.id, onSuccess: refresh });
  const restart = useToolMutation("services.restart", { space: space.id, onSuccess: refresh });
  const remove = useToolMutation("services.delete", {
    space: space.id,
    onSuccess: () => {
      refresh();
      navigate(`/spaces/${space.id}/automations?view=services`);
    },
  });
  const back = (
    <Link to={`/spaces/${space.id}/automations?view=services`} className={buttonLinkClass("ghost")}>
      <ArrowLeftIcon aria-hidden="true" className="size-4" /> Services
    </Link>
  );
  if (got.isPending)
    return (
      <Page title="Service" actions={back}>
        <RowsSkeleton label="Loading the service" />
      </Page>
    );
  if (got.isError)
    return (
      <Page title="Service" actions={back}>
        <ErrorBlock error={got.error} onRetry={() => void got.refetch()} />
      </Page>
    );
  const s = got.data.service;
  const status = serviceStatus(s);
  const up = ["running", "starting", "restarting", "waiting"].includes(s.status);
  const authorizedByMe = s.authorization.state === "member" && s.authorization.personId === me?.id;
  const pendingConsent = s.authorization.state === "pending";
  const canGrant =
    can("services.consent") &&
    s.authorization.state !== "member" &&
    (!s.authorization.personId || s.authorization.personId === me?.id);
  const error = start.error ?? stop.error ?? restart.error ?? consent.error;
  return (
    <Page
      title={s.name}
      description={s.description ?? commandLine(s.definition.command)}
      actions={
        <>
          {back}
          {can("services.start") && !up && !pendingConsent ? (
            <Button variant="primary" disabled={start.isPending} onClick={() => start.mutate({ id: s.id })}>
              <PlayIcon aria-hidden="true" className="size-4" /> Start
            </Button>
          ) : null}
          {can("services.stop") && up ? (
            <Button disabled={stop.isPending} onClick={() => stop.mutate({ id: s.id })}>
              <StopIcon aria-hidden="true" className="size-4" /> Stop
            </Button>
          ) : null}
          {can("services.restart") && !pendingConsent ? (
            <Button disabled={restart.isPending} onClick={() => restart.mutate({ id: s.id })}>
              <ArrowPathIcon aria-hidden="true" className="size-4" /> Restart
            </Button>
          ) : null}
          {can("services.delete") ? (
            <Button variant="ghost" onClick={() => setConfirm(true)}>
              <TrashIcon aria-hidden="true" className="size-4" /> Delete
            </Button>
          ) : null}
        </>
      }
    >
      <Outcome error={error} />
      {s.status === "failed" ? (
        <Callout tone="danger" title="It stopped restarting">
          {s.statusReason ?? "It failed."} Look at its logs, fix what is wrong, and start it again.
        </Callout>
      ) : null}
      {got.data.pendingUpdate && can("services.reviewUpdate") ? (
        <ReviewUpdate
          key={got.data.pendingUpdate.id}
          service={s}
          proposal={got.data.pendingUpdate}
          spaceId={space.id}
          refresh={refresh}
        />
      ) : null}
      <Group title="Status">
        <div className="flex flex-col gap-2">
          <Fact label="State">
            <span className="inline-flex items-center gap-2">
              <StatusDot look={status.dot} small />
              {status.word}
              <span className="text-ink-subtle">{serviceSubline(s)}</span>
            </span>
            {s.statusReason && s.status !== "failed" ? (
              <span className="block text-micro text-ink-subtle">{s.statusReason}</span>
            ) : null}
          </Fact>
          {s.pid !== null ? <Fact label="PID">{s.pid}</Fact> : null}
          {s.startedAt ? (
            <Fact label="Started">
              <Time iso={s.startedAt} />
            </Fact>
          ) : null}
          <Fact label="Restarts">{s.restartCount}</Fact>
          {s.lastExitAt ? (
            <Fact label="Last exit">
              {s.lastExitSignal ? `Ended by ${s.lastExitSignal}` : `Code ${s.lastExitCode}`},{" "}
              <Time iso={s.lastExitAt} />
            </Fact>
          ) : null}
          {s.port !== null && s.previewPath ? (
            <Fact label="Port">
              <a
                href={s.previewPath}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 link"
              >
                {s.port} <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-3.5" />
              </a>
            </Fact>
          ) : null}
          <Fact label="Runs as">{s.runAs === "space" ? "The space" : s.user}</Fact>
          <Fact label="TurnPanel access">
            {pendingConsent
              ? "Waiting for approval"
              : s.authorization.state === "space"
                ? "Acts as the space"
                : authorizedByMe
                  ? "Acts as you"
                  : "Acts as the authorizing member"}
          </Fact>
          <Fact label="Made by">
            {actorWords(s.createdBy, space.id)}, <Time iso={s.createdAt} />
          </Fact>
          {s.updatedBy ? (
            <Fact label="Changed by">
              {actorWords(s.updatedBy, space.id)}, <Time iso={s.updatedAt} />
            </Fact>
          ) : null}
        </div>
      </Group>
      {canGrant || authorizedByMe ? (
        <div ref={consentTarget} tabIndex={-1}>
          <Group title="Member authorization">
            {canGrant ? (
              <Button onClick={() => setConsentRevision(s.authorization.revision)}>Allow to run as me</Button>
            ) : (
              <Button disabled={consent.isPending} onClick={() => consent.mutate({ id: s.id, grant: false })}>
                Withdraw authorization and stop
              </Button>
            )}
          </Group>
        </div>
      ) : null}
      <ConfirmDialog
        open={consentRevision !== undefined}
        onOpenChange={(open) => {
          if (!open) setConsentRevision(undefined);
        }}
        title={`Allow "${s.name}" to run as you?`}
        confirmLabel="Allow to run as me"
        pending={consent.isPending}
        error={consent.error}
        onConfirm={() => consent.mutate({ id: s.id, grant: true, revision: consentRevision })}
      >
        <p>
          This service will run under your space user and use your TurnPanel permissions after you sign out.
          Jobs it starts can use your saved harness sign-ins.
        </p>
        <p>
          Review the command and files it runs. You can withdraw this authorization from the service page.
        </p>
        <code className="block whitespace-pre-wrap break-words">{commandLine(s.definition.command)}</code>
      </ConfirmDialog>
      <Group title="Logs">
        <LiveLogs s={s} spaceId={space.id} />
      </Group>
      <Group title="Settings" note="Agents change these through services.update; both see the same settings.">
        <Settings
          key={s.id}
          s={s}
          spaceId={space.id}
          editable={can("services.update") && (s.authorization.state !== "member" || authorizedByMe)}
        />
      </Group>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Delete "${s.name}"?`}
        confirmLabel="Delete service"
        danger
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => remove.mutate({ id: s.id })}
      >
        <p>Its processes are stopped, all of them, and its settings and logs are deleted.</p>
      </ConfirmDialog>
    </Page>
  );
}
