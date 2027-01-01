import {
  ArchiveBoxIcon,
  ArrowDownIcon,
  ArrowsRightLeftIcon,
  ArrowTopRightOnSquareIcon,
  BugAntIcon,
  ChevronLeftIcon,
  EllipsisHorizontalIcon,
  PencilIcon,
} from "@heroicons/react/24/outline";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Job, JobEvent, Space } from "@turnpanel/api";
import { filesPageLink } from "@turnpanel/api";
import { DropdownMenu } from "radix-ui";
import {
  lazy,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { useActions } from "../actions/context";
import { useCan } from "../api/capabilities";
import { toolKey, useApi, useTool, useToolMutation } from "../api/hooks";
import { useSession } from "../auth/session";
import { useSignInMethods } from "../auth/turnpanel";
import { rememberAlwaysAllow } from "../composer/always-allow";
import { JobPermissionControl, useJobPermission } from "../composer/job-slots";
import { usePhoneComposer } from "../composer/Region";
import { JobDesktopPreview } from "../DesktopJob";
import { Button, field, floatLayer, IconButton, menuItem } from "../design/button";
import { copyText } from "../design/clipboard";
import { ErrorBlock } from "../design/kit";
import { randomId } from "../design/random-id";
import { StatusDot } from "../design/status-dot";
import { Time } from "../design/time";
import { toast } from "../design/toast";
import { useServerBuild } from "../developer/build";
import { downloadSpaceFile, FilePreviewDialog } from "../files/FilePreviewDialog";
import { previewableKind, rawFileUrl } from "../files/raw";
import { refreshAccountViews } from "../harnesses/accounts-live";
import { HarnessSignInDialog } from "../harnesses/HarnessLogin";
import { HarnessLogo } from "../harnesses/HarnessLogo";
import { providerSettingsHref } from "../models/availability";
import { TypingIndicator, TypingReporter } from "../people/PresenceViews";
import { useJobOwners } from "../people/useJobOwners";
import { ShellLayoutContext } from "../shell/context";
import { shellInfo } from "../shell/desktop";
import { HostBanner, onHost } from "../spaces/HostMarker";
import { useResumedPlace } from "../spaces/resume";
import { useSpace } from "../spaces/SpaceLayout";
import type { SurfaceHost } from "../surfaces";
import { useVoiceSession } from "../voice/VoicePanel";
import { usePreferences } from "../workspace/preferences";
import { BackgroundTasks, useJobTasks } from "./BackgroundTasks";
import { backgroundWait } from "./background";
import { jobDebugLog } from "./debug-log";
import { FindBar } from "./FindBar";
import { JobComposer } from "./JobComposer";
import { JobStats, JobToolbar } from "./JobToolbar";
import { AppViewContext } from "./McpApp";
import type { MessageActions } from "./MessageActions";
import { type Outgoing, stillOutgoing, userMessageCount } from "./outgoing";
import { ReadOnlyJobNotice } from "./ReadOnlyJobNotice";
import {
  keysOf,
  pendingForYou,
  promptsOf,
  RequestPanel,
  RequestStrip,
  slotFor,
  useAnswered,
} from "./RequestPanel";
import { BACKGROUND_WORD, statusLook, waitingFor as waitingForAnswer } from "./status";
import { TakeOverDialog } from "./TakeOverDialog";
import { PendingMessage, type TranscriptContext, TranscriptView } from "./TranscriptView";
import { OLDER_PAGE } from "./thread-cache";
import { useJobArchive, usePendingJobArchives } from "./useJobArchive";
import { useJobTranscript } from "./useJobTranscript";
import { useTranscriptScroll } from "./useTranscriptScroll";

const MoveJobDialog = lazy(() => import("./MoveJobDialog").then((m) => ({ default: m.MoveJobDialog })));

/** The event is about `id`: its message, call, approval, question, elicitation or request. */
function mentions(e: JobEvent, id: string): boolean {
  const d = e.data as Record<string, unknown>;
  return (
    d.messageId === id ||
    d.callId === id ||
    d.approvalId === id ||
    d.questionId === id ||
    d.elicitationId === id ||
    d.requestId === id
  );
}

/**
 * The job view (screens.md §2, job-events.md): header, transcript, composer. It loads the events, follows
 * `job:<id>` live and answers approvals and questions inline. Keyed by the job: the route keeps the same
 * element when only the job id changes, and a page kept across jobs would show the last job's transcript
 * (its store ignores events at or below the seq it already holds).
 */
export function JobPage() {
  const { jobId = "" } = useParams();
  const space = useSpace();
  return <JobView key={jobId} jobId={jobId} space={space} />;
}

/**
 * The job view inside an app's page (`job.embed`, apps.md section 2): the same transcript and composer in a box of
 * its own, which scrolls by itself. `readOnly` leaves out the message box and anything that writes; `compact` the
 * header and the composer's controls. `page` is for a page of its own around the chat (Director, director.md
 * section 11): no header, the full composer, and the job page's measure and padding.
 */
export interface JobEmbed {
  readOnly: boolean;
  compact: boolean;
  page?: boolean;
  /** Use a wider chat column and let replies fill it (Director chat). */
  wide?: boolean;
  /**
   * The agent's own name in place of its harness's on each reply (Director's, director.md section 11). Its replies
   * with nothing from a person between them also show as one, with a time where each later part began.
   */
  agentName?: string;
  workTarget?: HTMLDivElement | null;
  aboveComposer?: ReactNode;
  /** Kept above the transcript whatever the composer's place holds, a request or nothing (Director's live jobs). */
  pinned?: ReactNode;
}
interface JobViewProps {
  jobId: string;
  space: Space;
  embed?: JobEmbed | undefined;
}

export function JobView(props: JobViewProps) {
  const voice = useVoiceSession(props.space.id, props.jobId);
  return <JobConversation {...props} voice={voice} />;
}

// Director owns the voice session so its controls stay visible even over a narrow Work panel.
export function JobConversation({
  jobId,
  space,
  embed,
  voice,
}: JobViewProps & { voice: ReturnType<typeof useVoiceSession> }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const me = useSession().data;
  const api = useApi();
  // An integration tool's interactive view (MCP Apps), read through TurnPanel, which is the server's client.
  const appViews = useMemo(
    () => ({
      view: (tool: string, read: boolean) =>
        api.callTool(
          "integrations.appView",
          {
            tool,
            read,
          },
          {
            space: space.id,
          },
        ),
    }),
    [api, space.id],
  );
  const can = useCan(space);
  // The job's status as the job list has it, live from the space stream: tells a thread held from before that its
  // turn has ended since (useJobTranscript).
  const listedStatus = useTool(
    "jobs.list",
    {},
    {
      space: space.id,
    },
  ).data?.items.find((j) => j.id === jobId)?.status;
  const {
    store,
    snapshot,
    job: loaded,
    loading,
    error,
    history,
    trimHistory,
  } = useJobTranscript(space.id, jobId, me?.id ?? "", listedStatus);
  const { older, loadUntil } = history;
  // A takeover changes the owner live (`job.owner`): the page follows it without a reload.
  const job = useMemo(
    () =>
      loaded && snapshot.ownerId
        ? {
            ...loaded,
            ownerId: snapshot.ownerId,
          }
        : loaded,
    [loaded, snapshot.ownerId],
  );
  const harnesses = useTool(
    "harnesses.list",
    {},
    {
      space: space.id,
    },
  );
  const { preferences } = usePreferences();
  const subJobs = useQuery({
    queryKey: toolKey("jobs.list", space.id, {
      parentJobId: jobId,
      descendants: true,
    }),
    queryFn: async ({ signal }) => {
      const items: Job[] = [];
      let cursor: string | undefined;
      do {
        const page = await api.callTool(
          "jobs.list",
          {
            parentJobId: jobId,
            descendants: true,
            limit: 200,
            ...(cursor
              ? {
                  cursor,
                }
              : {}),
          },
          {
            space: space.id,
            signal,
          },
        );
        items.push(...page.items);
        cursor = page.next ?? undefined;
      } while (cursor);
      return {
        items,
        next: null,
      };
    },
  });
  // The harness's background processes are reached from here, never from the sidebar (screens.md, "Sub-jobs").
  const tasks = useJobTasks(space.id, jobId, job);
  const send = useToolMutation("jobs.send", {
    space: space.id,
  });
  const stop = useToolMutation("jobs.stop", {
    space: space.id,
  });
  const stopTask = useToolMutation("jobs.stopTask", {
    space: space.id,
  });
  const respond = useToolMutation("jobs.respond", {
    space: space.id,
  });
  const uiRespond = useToolMutation("ui.respond", {
    space: space.id,
  });
  const installApp = useToolMutation("apps.install", {
    space: space.id,
  });
  const dismissRequest = useToolMutation("requests.dismiss", {
    space: space.id,
  });
  const consent = useToolMutation("automations.consent", {
    space: space.id,
  });
  const cleanup = useToolMutation("requests.cleanup", {
    space: space.id,
  });
  const directorConfirm = useToolMutation("director.confirm", {});
  const rename = useToolMutation("jobs.rename", {
    space: space.id,
  });
  const archive = useJobArchive();
  const pendingArchive = usePendingJobArchives(space.id).get(jobId);
  const edit = useToolMutation("jobs.edit", {
    space: space.id,
  });
  const setMode = useToolMutation("jobs.setPermissionMode", { space: space.id });
  const retry = useToolMutation("jobs.retry", {
    space: space.id,
  });
  const removeMessage = useToolMutation("jobs.deleteMessage", {
    space: space.id,
  });
  const fork = useToolMutation("jobs.fork", {
    space: space.id,
  });
  const feedback = useToolMutation("jobs.feedback", {
    space: space.id,
  });
  const people = useTool(
    "people.list",
    {},
    {
      enabled: can("people.list"),
    },
  );
  const [params, setParams] = useSearchParams();
  // A notification points at an approval, a question or a message (notifications.md); a background task in the
  // job's Background tasks list points at the call that started it.
  // Embedded, the address is the app's page, whose parameters aren't about this job.
  const targetId =
    embed && !embed.page ? null : (params.get("request") ?? params.get("message") ?? params.get("call"));
  const [signingIn, setSigningIn] = useState(false);
  const switchHarness = useToolMutation("jobs.switchHarness", {
    space: space.id,
  });
  const [movingJob, setMovingJob] = useState(false);
  const serverBuild = useServerBuild();
  useEffect(() => {
    if (!embed && params.get("move") === "1") {
      setMovingJob(true);
      const next = new URLSearchParams(params);
      next.delete("move");
      setParams(next, { replace: true });
    }
  }, [embed, params, setParams]);
  const [takingOver, setTakingOver] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState("");
  const harnessId = snapshot.harness ?? job?.harness ?? "";
  const harness = harnesses.data?.items.find((h) => h.id === harnessId);
  const harnessLabel = harness?.label ?? harnessId;
  const status = snapshot.status ?? job?.status ?? "idle";
  const archived =
    pendingArchive === undefined ? (snapshot.archived ?? job?.archivedAt != null) : pendingArchive !== null;
  const personId = me?.id ?? "";
  const isOwner = job?.ownerId === personId;
  // A sub-agent the parent's harness ran by itself is its record, read-only (jobs.md section 3).
  const subagent = job?.origin?.kind === "harness_subagent";
  const parentJobId = job?.parentJobId ?? "";
  const parent = useTool(
    "jobs.get",
    {
      jobId: parentJobId,
      afterSeq: 0,
      limit: 1,
    },
    {
      space: space.id,
      enabled: subagent && parentJobId !== "",
    },
  );
  const isAdmin = space.role === "admin" || me?.role === "owner" || me?.role === "admin";
  // Only the owner writes to a job (jobs.md section 9); a job that runs as the space is its admins'. Until the job
  // has loaded the page assumes it is yours, so the composer doesn't flash away.
  const mayWrite = !job || job.ownerId === personId || (job.ownerId === "space" && isAdmin);
  const ownerOf = useJobOwners(space.id);
  const owner = job ? ownerOf(job) : undefined;
  // Someone else's waiting job says who it waits for, not "Needs you" (jobs.md §4).
  const look = statusLook(
    { status, resumesAt: snapshot.resumesAt ?? job?.resumesAt },
    job
      ? waitingForAnswer({ status, ownerId: job.ownerId }, { personId, spaceAdmin: isAdmin }, owner?.name)
      : undefined,
  );
  const readOnlyForYou = !mayWrite && !subagent;
  // Another member's job can be taken over, to carry on with it on your own accounts (jobs.md section 9).
  const mayTakeOver =
    readOnlyForYou && job?.ownerId !== "space" && can("jobs.takeOver") && embed?.readOnly !== true;
  // An app showing the chat read-only: nothing here writes to the job.
  const appReadOnly = embed?.readOnly === true;
  const turnActive = snapshot.turnActive || status === "running" || status === "waiting";
  // What the job waits for in the background once its turn is over: its tasks as the job list has them, brought up
  // to date by the job stream's own reports, and the agents its harness runs in the background.
  const canStopTasks = harness?.capabilities.stopTask === true;
  const background = useMemo(() => {
    const byId = new Map(tasks.map((t) => [t.taskId, t]));
    for (const t of Object.values(snapshot.tasks)) byId.set(t.taskId, t);
    return backgroundWait(
      {
        status,
      },
      [...byId.values()],
      subJobs.data?.items ?? [],
      {
        canStopTasks,
      },
    );
  }, [tasks, snapshot.tasks, status, subJobs.data, canStopTasks]);
  // Messages sent from here that the transcript doesn't show yet: drawn as faded bubbles until they arrive.
  const [sent, setSent] = useState<Outgoing[]>([]);
  const outgoing = useMemo(() => stillOutgoing(snapshot.items, sent), [snapshot.items, sent]);
  const userCount = useRef(0);
  userCount.current = userMessageCount(snapshot.items);
  useEffect(() => {
    if (outgoing.length < sent.length) setSent(outgoing);
  }, [outgoing, sent]);
  const sendMessage = async (message: Parameters<typeof send.mutateAsync>[0]["message"]) => {
    const id = randomId();
    setSent((now) => [
      ...now,
      {
        id,
        text: message.text,
        state: "sending",
        after: userCount.current,
      },
    ]);
    try {
      const result = await send.mutateAsync({
        jobId,
        message,
      });
      setSent((now) =>
        result.delivered === "steer"
          ? now.filter((o) => o.id !== id)
          : result.delivered === "queued"
            ? now.map((o) =>
                o.id === id
                  ? {
                      ...o,
                      state: "queued",
                    }
                  : o,
              )
            : now,
      );
      return result;
    } catch (e) {
      setSent((now) => now.filter((o) => o.id !== id));
      throw e;
    }
  };
  const waitingFor = (o: Outgoing) =>
    status === "queued"
      ? "Queued. Waiting for a free slot."
      : o.state === "queued"
        ? status === "starting"
          ? `Queued. It will be sent once ${harnessLabel} has started.`
          : "Queued. It will be sent when this turn ends."
        : status === "starting"
          ? `Starting ${harnessLabel}…`
          : "Sending…";
  // Messages the job holds behind its turn, whoever sent them (another tab, a person, the agent that started this
  // helper), shown while that turn runs; one this tab sent shows once, as the job's.
  const waitingBehind = turnActive || status === "starting" ? snapshot.queued : [];
  const pending = (() => {
    const held = waitingBehind.map((q) => q.text);
    const mine = outgoing.filter((o) => {
      if (o.state !== "queued") return true;
      const at = held.indexOf(o.text);
      if (at < 0) return true;
      held.splice(at, 1);
      return false;
    });
    return [
      ...waitingBehind.map((q) => ({
        id: q.messageId,
        text: q.text,
        waitingFor: "Queued. It will be sent when this turn ends.",
      })),
      ...mine.map((o) => ({ id: o.id, text: o.text, waitingFor: waitingFor(o) })),
    ];
  })();
  const phone = usePhoneComposer();
  const resumedPlace = useResumedPlace(me?.id, space.id);
  const resumed = embed ? undefined : resumedPlace;
  // A notification about something still waiting lands on it in the composer's place, at the end of the chat.
  const targetWaiting =
    targetId !== null &&
    snapshot.items.some(
      (i) =>
        ((i.type === "approval" && i.approvalId === targetId) ||
          (i.type === "question" && i.questionId === targetId) ||
          (i.type === "request" && i.requestId === targetId)) &&
        !i.resolved,
    );
  const { end, scroller, following, showJump, jump, stopFollowing } = useTranscriptScroll(
    `${snapshot.lastSeq}:${loading}:${pending.length}`,
    !loading && (!targetId || targetWaiting),
    // Coming back to this job scrolled up (screens.md section 2, "Coming back"): stay put instead of following.
    resumed ? !resumed.atEnd : false,
    turnActive,
  );
  // Find searches what is drawn, and coming back scrolled up restores a position measured over the whole thread:
  // both draw all of it, loaded first (ticket #112). Otherwise the latest part is drawn and more as you scroll up.
  const [finding, setFinding] = useState(false);
  const [resumedAway] = useState(() => (resumed ? !resumed.atEnd : false));
  const wholeThread = finding || resumedAway;
  // Only retire history after new work, never while reading older turns, searching or following a link.
  const checkedAt = useRef<number | null>(null);
  useEffect(() => {
    if (loading || embed?.agentName === undefined) return;
    if (checkedAt.current === null || wholeThread || targetId || history.loadingOlder || !following.current) {
      checkedAt.current = snapshot.lastSeq;
      return;
    }
    if (turnActive || snapshot.lastSeq - checkedAt.current < OLDER_PAGE) return;
    checkedAt.current = snapshot.lastSeq;
    let live = true;
    void trimHistory(() => live && following.current).catch(() => {});
    return () => {
      live = false;
    };
  }, [
    loading,
    embed?.agentName,
    wholeThread,
    targetId,
    history.loadingOlder,
    following,
    snapshot.lastSeq,
    turnActive,
    trimHistory,
  ]);
  const { loadAll } = history;
  useEffect(() => {
    if (wholeThread && !loading && older) void loadAll().catch(() => {});
  }, [wholeThread, loading, older, loadAll]);
  const content = useRef<HTMLDivElement>(null);
  // The top edges the request panel may grow to: the page's sticky header, or the embedded chat's scroller.
  const pageTop = useRef<HTMLElement>(null);
  const embedTop = useRef<HTMLDivElement>(null);
  const [target, setTarget] = useState<string | null>(null);
  const [targetGone, setTargetGone] = useState(false);
  // An older target is loaded first: the pages before the latest until one holds it (ticket #112).
  const [seeking, setSeeking] = useState(false);
  useEffect(() => {
    if (loading || !targetId || targetWaiting) return;
    if (document.querySelector(`[data-target~="${targetId.replace(/[^\w-]/g, "\\$&")}"]`)) return;
    let live = true;
    setSeeking(true);
    loadUntil((e) => mentions(e, targetId))
      .catch(() => false)
      .finally(() => {
        if (live) setSeeking(false);
      });
    return () => {
      live = false;
      setSeeking(false);
    };
  }, [loading, targetId, targetWaiting, loadUntil]);
  // Bring the message a notification pointed at into view and ring it for a few seconds.
  useEffect(() => {
    if (loading || seeking || !targetId || targetWaiting) return;
    const el = document.querySelector(`[data-target~="${targetId.replace(/[^\w-]/g, "\\$&")}"]`);
    if (!el) {
      if (!older) setTargetGone(true);
      return;
    }
    stopFollowing();
    el.scrollIntoView?.({
      block: "center",
    });
    (el as HTMLElement).focus?.({
      preventScroll: true,
    });
    setTarget(targetId);
    const timer = setTimeout(() => setTarget(null), 4000);
    return () => clearTimeout(timer);
  }, [loading, seeking, older, targetId, targetWaiting, stopFollowing]);
  // Without the frame (a bare test render) the panel is taken to be beside the sheet.
  const panelInline = useContext(ShellLayoutContext)?.panelInline ?? true;
  const uiActions = useActions();

  /** A file a job points at, previewed over the page before it is downloaded (ticket #56). */
  const [previewing, setPreviewing] = useState<string | null>(null);
  // Opens the file on this computer when the person is at it, as v1 did, and downloads it anywhere else (or, from
  // the preview, which has its own Download, says why it can't).
  const openInApp = useCallback(
    async (
      path: string,
      o: {
        orDownload: boolean;
      },
    ) => {
      try {
        const r = await api.callTool(
          "files.open",
          {
            path,
          },
          {
            space: space.id,
          },
        );
        if (r.opened) return;
        if (r.link) {
          setPreviewing(null);
          navigate(r.link);
          return;
        }
      } catch (e) {
        toast({
          title: "Couldn't open the file",
          body: (e as Error).message,
          tone: "error",
        });
        return;
      }
      if (o.orDownload) downloadSpaceFile(space.id, path);
      else
        toast({
          title: "Can't open it here",
          body: "Files open in an app only on the computer running TurnPanel. Download it instead.",
        });
    },
    [api, navigate, space.id],
  );
  const openPath = useCallback(
    async (path: string) => {
      try {
        const location = await api.callTool("files.resolve", { path }, { space: space.id });
        if (location.kind === "folder") navigate(filesPageLink(space.id, { path: location.path }));
        else if (location.kind === "missing") navigate(filesPageLink(space.id, { file: path }));
        else if (previewableKind(location.path)) setPreviewing(location.path);
        else await openInApp(location.path, { orDownload: true });
      } catch (e) {
        toast({ title: "Couldn't open this path", body: (e as Error).message, tone: "error" });
      }
    },
    [api, navigate, openInApp, space.id],
  );
  const sendAsync = send.mutateAsync;
  const stopTaskAsync = stopTask.mutateAsync;
  const respondAsync = respond.mutateAsync;
  const uiRespondAsync = uiRespond.mutateAsync;
  const installAppAsync = installApp.mutateAsync;
  const dismissRequestAsync = dismissRequest.mutateAsync;
  const consentAsync = consent.mutateAsync;
  const cleanupAsync = cleanup.mutateAsync;
  const directorConfirmAsync = directorConfirm.mutateAsync;
  const editAsync = edit.mutateAsync;
  const retryAsync = retry.mutateAsync;
  const removeMessageAsync = removeMessage.mutateAsync;
  const forkAsync = fork.mutateAsync;
  const feedbackAsync = feedback.mutateAsync;

  const host: SurfaceHost = useMemo(
    () => ({
      onOutcome: async () => {},
      onReply: async (text) => {
        await sendAsync({
          jobId,
          message: {
            text,
            attachments: [],
          },
        });
      },
      navigate: (route) => navigate(route),
      // An agent's <action> button (actions.md section 3) runs through the frame's one action runner.
      ...(uiActions
        ? {
            describeAction: (id: string, params: Record<string, string>) => {
              const v = uiActions.check(id, params, "agent");
              return v.ok
                ? {
                    ok: true,
                    label: v.action.label,
                    icon: v.action.icon,
                  }
                : {
                    ok: false,
                    reason: v.reason,
                    label: v.action?.label,
                    icon: v.action?.icon,
                  };
            },
            runAction: (id: string, params: Record<string, string>) =>
              void uiActions.run(id, params, "agent"),
          }
        : {}),
      // Images and videos a job shows stream from the space's file address; a path opens on the Files page.
      fileUrl: (path, o) => rawFileUrl(space.id, path, o),
      openPath: (path) => void openPath(path),
      pathLink: (path) => filesPageLink(space.id, { file: path }),
    }),
    [sendAsync, jobId, navigate, space.id, uiActions, openPath],
  );
  const rewind = harness?.capabilities.rewind;
  // Fork through a message, or the whole history without one. The forker owns the new job.
  const forkAt = useCallback(
    async (messageId?: string) => {
      try {
        const forked = await forkAsync(
          messageId
            ? {
                jobId,
                messageId,
              }
            : {
                jobId,
              },
        );
        void client.invalidateQueries({
          queryKey: ["tool", "jobs.list", space.id],
        });
        toast("Forked into a new job");
        navigate(`/spaces/${space.id}/jobs/${forked.id}`);
      } catch (e) {
        toast({
          title: "Couldn't fork the job",
          body: e instanceof Error ? e.message : undefined,
          tone: "error",
        });
        throw e;
      }
    },
    [forkAsync, jobId, client, space.id, navigate],
  );
  const forkWhole = () => forkAt().catch(() => {});
  const names = useMemo(
    () => new Map((people.data?.items ?? []).map((p) => [p.id, p.name || p.email || "You"])),
    [people.data],
  );
  //
  // while one person reaches it. Faces come from people.inSpace, which every member may read.
  const methods = useSignInMethods().data;
  const inSpace = useTool(
    "people.inSpace",
    {},
    {
      space: space.id,
      staleTime: 60_000,
    },
  );
  const faces = useMemo(() => new Map((inSpace.data?.items ?? []).map((p) => [p.id, p])), [inSpace.data]);
  //
  const shared = methods !== undefined;
  const actions: MessageActions = useMemo(
    () => ({
      spaceId: space.id,
      personId,
      canAct: can("jobs.edit") && !subagent && mayWrite && !appReadOnly,
      rewindBlocked:
        harness && rewind === false
          ? `${harnessLabel} can't continue from an earlier message, so edit, retry, delete and fork aren't available. Start a new job instead.`
          : null,
      busyReason: archived
        ? "Restore this job to change its history."
        : turnActive
          ? "Stop the running turn first."
          : null,
      edit: async (messageId, message) => {
        await editAsync({
          jobId,
          messageId,
          message: {
            text: message.text,
            attachments: [...message.attachments],
          },
        });
      },
      retry: async (messageId) => {
        try {
          await retryAsync({
            jobId,
            messageId,
          });
        } catch (e) {
          toast({
            title: "Couldn't run it again",
            body: e instanceof Error ? e.message : undefined,
            tone: "error",
          });
          throw e;
        }
      },
      remove: async (messageId) => {
        await removeMessageAsync({
          jobId,
          messageId,
        });
      },
      fork: forkAt,
      rate: async (messageId, rating) => {
        try {
          await feedbackAsync({
            jobId,
            messageId,
            rating,
          });
        } catch (e) {
          toast({
            title: "Couldn't save that",
            body: e instanceof Error ? e.message : undefined,
            tone: "error",
          });
          throw e;
        }
      },
    }),
    [
      space.id,
      personId,
      can,
      subagent,
      mayWrite,
      appReadOnly,
      harness,
      rewind,
      harnessLabel,
      archived,
      turnActive,
      jobId,
      editAsync,
      retryAsync,
      removeMessageAsync,
      forkAt,
      feedbackAsync,
    ],
  );
  const alwaysMode =
    harness?.id === "codex" && harness.permissionModes.find((mode) => mode.level === "always");
  const sandboxRecoveryMode =
    alwaysMode &&
    job &&
    status === "failed" &&
    (snapshot.permissionMode ?? job.permissionMode) !== alwaysMode.id &&
    !archived &&
    !appReadOnly &&
    !subagent &&
    can("jobs.setPermissionMode") &&
    (isOwner || can("harnesses.setPermissionMode"))
      ? alwaysMode.id
      : undefined;
  const { mutateAsync: setModeAsync } = setMode;
  // The top bar's pills change the job the same way the composer does (ticket #226).
  const toolbarPermission = useJobPermission({
    space,
    spaceId: space.id,
    jobId,
    harness,
    canAct: !archived && !appReadOnly && !subagent && can("jobs.send"),
    ownJob: isOwner,
  });
  const accountsEnabled = Boolean(
    isOwner && harness && harness.loginFlow !== "none" && !appReadOnly && !subagent,
  );
  const myAccounts = useTool(
    "accounts.list",
    { service: harness?.id ?? "" },
    { enabled: accountsEnabled, staleTime: 60_000 },
  );
  const switchAccount = useToolMutation("accounts.switch", {
    onSuccess: () => refreshAccountViews(client),
    onError: (e) => toast({ title: "Couldn't switch the account", body: e.message, tone: "error" }),
  });
  const modelSettings = can("providers.set")
    ? providerSettingsHref(space.id, snapshot.model ?? job?.model)
    : null;
  const ctx: TranscriptContext = useMemo(
    () => ({
      store,
      wide: Boolean(embed?.wide),
      modelSettings,
      harnessLabel: embed?.agentName ?? harnessLabel,
      labelOf: (id: string) =>
        embed?.agentName ?? harnesses.data?.items.find((h) => h.id === id)?.label ?? id,
      mergeRuns: embed?.agentName !== undefined,
      turnActive,
      archived,
      actions,
      target,
      sender: (by) => {
        if (!shared || !by) return null;
        const id = by.type === "key" ? by.personId : by.type === "person" ? by.id : null;
        if (!id) return null;
        const face = faces.get(id);
        return {
          id,
          name: face?.name || names.get(id) || "",
          image: face?.image ?? null,
        };
      },
      host,
      // Shown in the composer's place wherever it can be answered (RequestPanel below), so the chat only notes it.
      answersPinned: !appReadOnly,
      jobHref: (id) => `/spaces/${space.id}/jobs/${id}`,
      expandEdits: preferences.expandEdits,
      background: background.length
        ? {
            items: background,
            // Embedded, the address is the app's page: there is nowhere here to open a call or another job.
            open:
              embed && !embed.page
                ? undefined
                : (item) =>
                    item.jobId
                      ? navigate(`/spaces/${space.id}/jobs/${item.jobId}`)
                      : item.callId
                        ? navigate({
                            search: `?${new URLSearchParams({ ...Object.fromEntries([...params].filter(([key]) => key !== "message" && key !== "request")), call: item.callId })}`,
                          })
                        : undefined,
            onStop:
              !appReadOnly && !subagent && can("jobs.stopTask") && (isOwner || isAdmin)
                ? async (item) => {
                    await stopTaskAsync({
                      jobId,
                      taskId: item.id,
                    });
                  }
                : undefined,
          }
        : undefined,
      recoverSandbox: sandboxRecoveryMode
        ? async () => {
            await setModeAsync({ jobId, mode: sandboxRecoveryMode });
            rememberAlwaysAllow(`job:${jobId}`);
            // The failed turn never reached Codex, so it runs again as it was, now in Always allow.
            try {
              await retryAsync({ jobId });
            } catch (e) {
              throw new Error(
                `Always allow is on for this job, but your message didn't run again${e instanceof Error ? ` (${e.message})` : ""}. Send it again to continue.`,
              );
            }
          }
        : undefined,
      signIn: harness && harness.loginFlow !== "none" ? () => setSigningIn(true) : undefined,
      // A surface's answer is recorded through ui.respond, which checks the outcome is one the surface offers.
      surfaceHost: (surfaceId) => ({
        ...host,
        airGap: client.getQueryData<{ airGap?: boolean }>(["tool", "settings.get"])?.airGap === true,
        onOutcome: async (outcome) => {
          await uiRespondAsync({
            jobId,
            surfaceId,
            outcome,
          });
        },
      }),
      requestHost: {
        personId,
        mayInstall: can("apps.install"),
        // The same call the app's page makes, with the hash the card showed. A job's own call can't approve.
        approveApp: async ({ appId, manifestHash }) => {
          const res = await installAppAsync({
            appId,
            approvedHash: manifestHash,
          });
          if (res.status !== "installed") {
            throw new Error("The app changed since it was asked for. Ask the job to install it again.");
          }
          void client.invalidateQueries({
            queryKey: toolKey("apps.list", space.id),
          });
        },
        dismissApp: async ({ requestId }) => {
          await dismissRequestAsync({
            jobId,
            requestId,
          });
        },
        consent: async ({ automationId, grant }) => {
          await consentAsync({
            id: automationId,
            grant,
          });
          void client.invalidateQueries({
            queryKey: toolKey("automations.list", space.id),
          });
        },
        appHref: `/spaces/${space.id}/apps`,
        automationHref: (id) => `/spaces/${space.id}/automations/${id}`,
        // Closing what a job left open stops its owner's processes: the owner or a space admin decides.
        mayCleanup: !appReadOnly && can("requests.cleanup") && (isOwner || isAdmin),
        decideHelp:
          !appReadOnly && isOwner && can("requests.decideHelp")
            ? async (requestId, decision) =>
                api.callTool("requests.decideHelp", { jobId, requestId, decision }, { space: space.id })
            : undefined,
        cleanup: async ({ requestId, close }) => {
          await cleanupAsync({ jobId, requestId, close });
        },
        directorConfirm: async (input) => {
          await directorConfirmAsync(input);
        },
      },
      responder: {
        personId,
        mayAnswer: (forPerson) =>
          !appReadOnly &&
          can("jobs.respond") &&
          (forPerson ? forPerson.id === personId : mayWrite && (isOwner || isAdmin)),
        waitingFor: job?.ownerId === "space" ? "a space admin" : owner?.name.split(/\s+/)[0],
        respond: (input) =>
          respondAsync({
            jobId,
            ...input,
          }),
        settingsHref: isAdmin ? `/spaces/${space.id}/settings/models` : undefined,
      },
    }),
    [
      modelSettings,
      api,
      host,
      store,
      harness,
      background,
      embed,
      navigate,
      subagent,
      stopTaskAsync,
      sandboxRecoveryMode,
      setModeAsync,
      retryAsync,
      preferences.expandEdits,
      harnessLabel,
      params,
      embed?.agentName,
      harnesses.data,
      turnActive,
      actions,
      target,
      shared,
      faces,
      names,
      archived,
      personId,
      can,
      isOwner,
      isAdmin,
      mayWrite,
      appReadOnly,
      job?.ownerId,
      owner?.name,
      respondAsync,
      uiRespondAsync,
      installAppAsync,
      dismissRequestAsync,
      consentAsync,
      cleanupAsync,
      directorConfirmAsync,
      client,
      jobId,
      space.id,
    ],
  );

  // What this job waits on from this person, one prompt at a time in the composer's place (RequestPanel).
  const asked = useMemo(
    () => (appReadOnly ? [] : promptsOf(pendingForYou(snapshot.items, ctx.responder, ctx.requestHost))),
    [appReadOnly, snapshot.items, ctx.responder, ctx.requestHost],
  );
  const { open: prompts, answered } = useAnswered(asked);
  // The view is keyed by the job, so this holds for this job only, and opening it again lands on the request.
  const [replying, setReplying] = useState<string | null>(null);
  if (error && embed) {
    // Deleted since the app asked, or no longer readable: a quiet line, never an error page inside an app.
    return (
      <div className="flex h-full items-center justify-center bg-sheet p-4">
        <p role="status" className="text-ui text-ink-muted">
          This job isn't available any more.
        </p>
      </div>
    );
  }
  if (error) {
    return (
      <div className="mx-auto flex max-w-[72ch] flex-col items-start gap-3 px-4 py-6 sm:px-6">
        <ErrorBlock error={error} />
        <Link to={`/spaces/${space.id}/jobs`} className="text-ui text-ink-muted underline">
          Back to jobs
        </Link>
      </div>
    );
  }
  const shownTitle = snapshot.title ?? job?.title ?? "Job";
  // On a phone the details stay pinned too, as one compact line.
  // Switching keeps the conversation; the next message goes to the new harness (jobs.md section 5c).
  const switchTargets = harnesses.data?.items.filter((h) => h.installed && h.id !== harnessId) ?? [];
  const switchBlocked = !job
    ? "Loading the job."
    : archived
      ? "Restore this job to switch harness."
      : turnActive || status === "starting" || status === "queued"
        ? "Stop the current turn to switch harness."
        : switchHarness.isPending
          ? "Switching…"
          : null;
  const toolbar = (
    <JobToolbar
      switchHarness={
        can("jobs.switchHarness") && !subagent && mayWrite
          ? {
              options: switchTargets,
              blocked: switchBlocked,
              onPick: (id) =>
                switchHarness.mutate({
                  jobId,
                  harness: id,
                }),
            }
          : undefined
      }
      job={job}
      snapshot={snapshot}
      harnessId={harnessId}
      harness={harness}
      owner={owner}
      personId={personId}
      onSignIn={harness && harness.loginFlow !== "none" ? () => setSigningIn(true) : undefined}
      permission={toolbarPermission}
      accounts={
        accountsEnabled && harness && (myAccounts.data?.items.length ?? 0) > 1
          ? {
              items: myAccounts.data?.items ?? [],
              busy: switchAccount.isPending,
              onSwitch: (accountId) => switchAccount.mutate({ service: harness.id, accountId }),
            }
          : undefined
      }
      onOpenFolder={
        job?.workdir && uiActions?.check("files.open", { path: job.workdir }).ok
          ? () => {
              const verdict = uiActions.run("files.open", { path: job.workdir });
              if (!verdict.ok)
                toast({ title: "Couldn't open the folder", body: verdict.reason, tone: "error" });
            }
          : undefined
      }
      compact={phone || embed !== undefined}
      lead={
        <span className={`inline-flex shrink-0 items-center ${phone ? "gap-1.5" : "mr-1 gap-2"}`}>
          {background.length ? (
            <>
              <span aria-hidden="true" className="background-wait-ring size-2.5 shrink-0 rounded-full" />
              <span className="text-ink">{BACKGROUND_WORD}</span>
            </>
          ) : (
            <>
              {look.dot === "none" ? null : <StatusDot look={look} small />}
              <span className={look.rank === 0 ? "font-semibold text-warning-ink" : "text-ink"}>
                {look.word}
                {status === "paused_usage_limit" && mayWrite && !appReadOnly ? (
                  <Button
                    onClick={() => {
                      void api
                        .callTool(
                          "jobs.resume",
                          {
                            jobId,
                          },
                          {
                            space: space.id,
                          },
                        )
                        .catch((error) => toast(String(error)));
                    }}
                  >
                    Resume
                  </Button>
                ) : null}
              </span>
            </>
          )}
          {job && !phone && !embed ? (
            <span className="text-ink-subtle">
              <Time iso={job.updatedAt} />
            </span>
          ) : null}
        </span>
      }
    />
  );
  const transcript = (
    <>
      {targetGone ? (
        <p role="status" className="mb-4 rounded-lg bg-warning/10 px-4 py-3 text-ui text-ink">
          The message this notification pointed at is no longer in the job. The job is shown as it is now.
        </p>
      ) : null}
      {loading ? (
        <div
          role="status"
          aria-busy="true"
          aria-label="Loading the transcript"
          className="flex flex-col gap-3"
        >
          <span className="skeleton ml-auto h-12 w-1/2" />
          <span className="skeleton h-20 w-4/5" />
          <span className="skeleton h-8 w-3/5" />
        </div>
      ) : (
        <AppViewContext.Provider value={appViews}>
          <TranscriptView
            workTarget={embed?.workTarget}
            snapshot={snapshot}
            ctx={ctx}
            history={history}
            all={wholeThread}
            reveal={targetWaiting ? null : targetId}
          />
        </AppViewContext.Provider>
      )}
      {!loading && pending.length > 0 ? (
        <div className="mt-6 flex flex-col gap-4">
          {pending.map((o) => (
            <PendingMessage key={o.id} text={o.text} waitingFor={o.waitingFor} />
          ))}
        </div>
      ) : null}
      <div ref={end} />
    </>
  );
  const jumpButton = showJump ? (
    <button
      type="button"
      onClick={jump}
      aria-label="Jump to latest message"
      title="Jump to latest message"
      className="pointer-events-auto fade-in absolute bottom-2 left-1/2 flex h-8 -translate-x-1/2 items-center gap-2 rounded-full bg-sheet px-3 text-micro font-semibold text-ink-muted shadow-float transition-colors duration-150 hover:text-ink focus-visible:outline-2 focus-visible:outline-primary"
    >
      <ArrowDownIcon aria-hidden="true" className="size-3.5" />
      Latest
    </button>
  ) : null;
  const mayArchive = can("jobs.archive") && (mayWrite || isAdmin);
  const copyDebugLog = () => {
    // The desktop shell answers at once when there is one; a browser has none, so it never holds the copy up.
    void shellInfo()
      .catch(() => null)
      .then((shell) =>
        copyText(
          jobDebugLog({
            job,
            jobId,
            space,
            snapshot,
            build: serverBuild.data,
            desktop: shell ? `${shell.version} (${shell.platform})` : null,
            now: new Date(),
            userAgent: navigator.userAgent,
            path: window.location.pathname,
          }),
          "Debug log",
        ),
      );
  };
  const toggleArchive = () =>
    archive.mutate(
      {
        space: space.id,
        jobId,
        restore: archived,
      },
      {
        onError: (error) =>
          toast({
            title: archived ? "Couldn't restore the job" : "Couldn't archive the job",
            body: error.message,
            tone: "error",
          }),
      },
    );
  const composer = (bare: boolean) => (
    <TypingReporter spaceId={space.id} jobId={jobId}>
      <JobComposer
        store={store}
        space={space}
        jobId={jobId}
        job={job}
        harness={harness}
        harnessLabel={harnessLabel}
        signInScope={harness?.accountScope ?? "person"}
        snapshot={snapshot}
        turnActive={turnActive}
        archived={archived}
        canAct={can("jobs.send")}
        voice={voice}
        onSend={sendMessage}
        onStop={() =>
          stop.mutateAsync({
            jobId,
          })
        }
        onSignIn={() => setSigningIn(true)}
        onRestore={mayArchive ? { run: toggleArchive, pending: pendingArchive !== undefined } : undefined}
        bare={bare}
      />
    </TypingReporter>
  );
  // What this job waits on from this person takes the composer's place (ticket #63), unless they chose to reply.
  const slot = slotFor(prompts, replying);
  const mayReply = !archived && can("jobs.send");
  const requestSlot = (bare: boolean, limitTop: RefObject<HTMLElement | null>) =>
    slot === "request" ? (
      <RequestPanel
        prompts={prompts}
        items={snapshot.items}
        responder={ctx.responder}
        requestHost={ctx.requestHost}
        harnessLabel={harnessLabel}
        permissionControl={
          harness && job ? (
            <JobPermissionControl
              space={space}
              spaceId={space.id}
              jobId={jobId}
              harness={harness}
              value={snapshot.permissionMode ?? job.permissionMode}
              canAct={!archived && mayWrite}
              ownJob={isOwner}
              inlineConfirmation
            />
          ) : null
        }
        focusId={targetWaiting ? targetId : null}
        limitTop={limitTop}
        onReplyInstead={mayReply ? () => setReplying(keysOf(prompts)) : undefined}
        onAnswered={answered}
      />
    ) : (
      <>
        {slot === "reply" ? (
          <RequestStrip prompts={prompts} harnessLabel={harnessLabel} onShow={() => setReplying(null)} />
        ) : null}
        {composer(bare)}
      </>
    );
  const takeOverBlocked = archived
    ? "Restore this job to take it over."
    : status === "starting"
      ? `${harnessLabel} is starting. Try again in a moment.`
      : null;
  const takeOverDialog = mayTakeOver ? (
    <TakeOverDialog
      open={takingOver}
      onOpenChange={setTakingOver}
      spaceId={space.id}
      jobId={jobId}
      ownerName={owner?.name}
      harnessLabel={harnessLabel}
      onSignIn={
        harness && harness.loginFlow !== "none"
          ? () => {
              setTakingOver(false);
              setSigningIn(true);
            }
          : undefined
      }
      onTakenOver={() => {
        void client.invalidateQueries({
          queryKey: ["tool", "jobs.list", space.id],
        });
        void client.invalidateQueries({
          queryKey: ["tool", "jobs.recent"],
        });
      }}
    />
  ) : null;
  const previewDialog = previewing ? (
    <FilePreviewDialog
      spaceId={space.id}
      path={previewing}
      onClose={() => setPreviewing(null)}
      onOpenInApp={() =>
        void openInApp(previewing, {
          orDownload: false,
        })
      }
    />
  ) : null;
  const signInDialog =
    harness && harness.loginFlow !== "none" ? (
      <HarnessSignInDialog
        open={signingIn}
        onOpenChange={setSigningIn}
        spaceId={space.id}
        spaceName={space.name}
        harness={harness}
        // Opened because the harness just said it isn't signed in: start a sign-in, whatever the list says.
        fresh
      />
    ) : null;
  if (embed) {
    const pad = embed.page ? "px-4 sm:px-8" : embed.compact ? "px-3" : "px-4";
    // A page of its own keeps the job page's reading width, centred (wider when requested).
    const measure = embed.page
      ? embed.wide
        ? "mx-auto w-full max-w-[1120px]"
        : "mx-auto w-full max-w-[860px]"
      : "";
    return (
      <div
        data-job-page
        data-job-embed={embed.compact ? "compact" : "full"}
        className="flex h-full min-h-0 flex-col bg-sheet text-ink"
      >
        {embed.compact || embed.page ? null : (
          <header className={`flex shrink-0 flex-col gap-1 ${pad} pt-3 pb-2`}>
            <h2 className="min-w-0 truncate font-display text-body font-semibold" title={shownTitle}>
              {shownTitle}
            </h2>
            {toolbar}
          </header>
        )}
        {archived ? (
          <p className={`shrink-0 ${measure} ${pad} py-1 text-ui text-ink-muted`}>
            This job is archived. Its transcript stays; restore it in TurnPanel to continue.
          </p>
        ) : null}
        {/* A request's panel may grow up to this box's bottom edge. */}
        <div ref={embedTop} className="shrink-0">
          {embed.pinned ? <div className={`${measure} ${pad}`}>{embed.pinned}</div> : null}
        </div>
        <div data-transcript-scroller className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div
            ref={content}
            className={`${measure} ${pad} ${embed.page ? "pt-4 pb-4 sm:pt-6" : embed.compact ? "py-2" : "pt-2 pb-4"}`}
          >
            {transcript}
          </div>
        </div>
        <div className={`shrink-0 ${measure}`}>
          <div className="pointer-events-none relative z-20 w-full">
            {jumpButton}
            <TypingIndicator spaceId={space.id} jobId={jobId} />
          </div>
          {!appReadOnly && !archived && !readOnlyForYou && slot !== "request" ? embed.aboveComposer : null}
          {appReadOnly || archived ? null : readOnlyForYou ? (
            <ReadOnlyJobNotice
              owner={owner}
              takeOver={
                mayTakeOver
                  ? {
                      run: () => setTakingOver(true),
                      blocked: takeOverBlocked,
                    }
                  : undefined
              }
            />
          ) : (
            requestSlot(embed.compact, embedTop)
          )}
        </div>
        {signInDialog}
        {movingJob && job ? (
          <Suspense fallback={null}>
            <MoveJobDialog jobId={job.id} spaceId={job.spaceId} onClose={() => setMovingJob(false)} />
          </Suspense>
        ) : null}
        {takeOverDialog}
        {previewDialog}
        {embed.page ? null : voice.consent}
      </div>
    );
  }
  return (
    <div data-job-page className="flex min-h-full flex-col">
      {onHost(space) ? <HostBanner space={space} /> : null}
      <header ref={pageTop} className="sticky top-0 z-10 border-b border-line bg-sheet/95 backdrop-blur-md">
        <FindBar
          contentRef={content}
          scrollRef={scroller}
          jobId={jobId}
          onNavigate={stopFollowing}
          onOpenChange={setFinding}
        />
        <div className="mx-auto flex w-full max-w-[860px] flex-col gap-0.5 px-4 pt-1.5 pb-1.5 sm:px-8 sm:pt-2">
          <div className="flex items-center gap-2">
            {!panelInline ? (
              <Link
                to={`/spaces/${space.id}/jobs`}
                aria-label="Back to jobs"
                className="-ml-2 inline-flex size-8 shrink-0 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink coarse:size-11"
              >
                <ChevronLeftIcon aria-hidden="true" className="size-5" />
              </Link>
            ) : null}
            {renaming ? (
              <form
                className="flex min-w-0 flex-1 gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  rename.mutate(
                    {
                      jobId,
                      title,
                    },
                    {
                      onSuccess: () => setRenaming(false),
                    },
                  );
                }}
              >
                <input
                  aria-label="Job title"
                  className={field}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
                <Button type="submit" variant="primary" disabled={!title.trim()}>
                  Save
                </Button>
                <Button variant="ghost" onClick={() => setRenaming(false)}>
                  Cancel
                </Button>
              </form>
            ) : (
              <h1 className="min-w-0 flex-1 truncate font-display text-body font-semibold" title={shownTitle}>
                {shownTitle}
              </h1>
            )}
            {phone || renaming ? null : <JobStats snapshot={snapshot} harnessId={harnessId} />}
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <IconButton label="Job actions" className="!size-8 coarse:!size-11">
                  <EllipsisHorizontalIcon aria-hidden="true" className="size-5" />
                </IconButton>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="end"
                  sideOffset={8}
                  className={`${floatLayer} pop-in z-50 w-56 rounded-md p-1.5`}
                >
                  {can("jobs.rename") && (mayWrite || isAdmin) ? (
                    <DropdownMenu.Item
                      className={menuItem}
                      onSelect={() => {
                        setTitle(shownTitle);
                        setRenaming(true);
                      }}
                    >
                      <PencilIcon aria-hidden="true" className="size-5 text-ink-muted" />
                      Rename
                    </DropdownMenu.Item>
                  ) : null}
                  {can("jobs.move") && (mayWrite || isAdmin) ? (
                    <DropdownMenu.Item className={menuItem} onSelect={() => setMovingJob(true)}>
                      <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-5 text-ink-muted" />
                      Move to space
                    </DropdownMenu.Item>
                  ) : null}
                  {mayTakeOver ? (
                    <DropdownMenu.Item
                      className={menuItem}
                      disabled={takeOverBlocked !== null}
                      onSelect={() => setTakingOver(true)}
                    >
                      <ArrowsRightLeftIcon aria-hidden="true" className="size-5 text-ink-muted" />
                      Take over
                    </DropdownMenu.Item>
                  ) : null}
                  {mayArchive ? (
                    <DropdownMenu.Item
                      className={menuItem}
                      disabled={pendingArchive !== undefined}
                      onSelect={toggleArchive}
                    >
                      <ArchiveBoxIcon aria-hidden="true" className="size-5 text-ink-muted" />
                      {archived ? "Restore" : "Archive"}
                    </DropdownMenu.Item>
                  ) : null}
                  <DropdownMenu.Separator className="my-1 h-px bg-line" />
                  <DropdownMenu.Item className={menuItem} onSelect={copyDebugLog}>
                    <BugAntIcon aria-hidden="true" className="size-5 text-ink-muted" />
                    Copy debug log
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
          {toolbar}
          {/* Where the composer would be, its notice says it with Restore; only a job without one says it here. */}
          {archived && (readOnlyForYou || subagent) ? (
            <p className="text-ui text-ink-muted">
              This job is archived. Its transcript stays; restore it to continue.
            </p>
          ) : null}
          {switchHarness.error ? (
            <p role="alert" className="text-ui text-error-ink">
              {switchHarness.error.message}
            </p>
          ) : null}
          {voice.error ? (
            <p role="alert" className="text-ui text-error-ink">
              {voice.error}
            </p>
          ) : null}
        </div>
      </header>

      <div className="mx-auto flex w-full max-w-[860px] flex-1 flex-col gap-4 px-4 pt-4 pb-4 sm:px-8 sm:pt-6">
        {subJobs.data && subJobs.data.items.length > 0 ? (
          <section aria-label="Sub-jobs" className="flex flex-col gap-1 rounded-md bg-well p-2">
            <h2 className="px-2 pt-1 text-micro font-semibold text-ink-subtle">Sub-jobs</h2>
            <ul>
              {(() => {
                const items = subJobs.data.items;
                const ordered: typeof items = [];
                const seen = new Set<string>();
                const visit = (parent: string) => {
                  for (const item of items) {
                    if (item.parentJobId !== parent || seen.has(item.id)) continue;
                    seen.add(item.id);
                    ordered.push(item);
                    visit(item.id);
                  }
                };
                visit(jobId);
                return ordered;
              })().map((s) => {
                let depth = 0;
                let parent = s.parentJobId;
                const seen = new Set([s.id]);
                while (parent && parent !== jobId && !seen.has(parent)) {
                  seen.add(parent);
                  depth++;
                  parent = subJobs.data.items.find((j) => j.id === parent)?.parentJobId ?? null;
                }
                const label = harnesses.data?.items.find((h) => h.id === s.harness)?.label ?? s.harness;
                const builtIn = s.origin?.kind === "harness_subagent";
                return (
                  <li
                    key={s.id}
                    style={{
                      marginInlineStart: depth * 16,
                    }}
                  >
                    <Link
                      to={`/spaces/${space.id}/jobs/${s.id}`}
                      className="flex min-h-9 items-center gap-2 rounded-sm px-2 text-ui hover:bg-wash coarse:min-h-11"
                    >
                      <span title={label} className="inline-flex shrink-0 text-ink-muted">
                        <HarnessLogo id={s.harness} label={label} className="size-4" />
                      </span>
                      <span className="min-w-0 flex-1 truncate">{s.title}</span>
                      {builtIn ? (
                        <span
                          title={`A sub-agent ${label} ran by itself inside this job`}
                          className="shrink-0 rounded-full bg-wash px-2 py-0.5 text-micro text-ink-subtle"
                        >
                          Built in
                        </span>
                      ) : null}
                      <span className="shrink-0 text-micro text-ink-subtle">{statusLook(s).word}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        <BackgroundTasks jobPath={`/spaces/${space.id}/jobs/${jobId}`} tasks={tasks} />

        <div ref={content} className="flex-1">
          {transcript}
        </div>
      </div>

      <div className="sticky bottom-0 z-10 bg-sheet">
        {space.kind === "regular" &&
          space.sandbox === "container" &&
          turnActive &&
          me &&
          job?.ownerId === me.id && <JobDesktopPreview space={space.id} jobId={jobId} />}
        {/* Jump back to the newest message. A zero-height rail keeps the control out of the layout: it floats over
            the last rows of the transcript, above the composer, so nothing it could cover moves when it comes. */}
        <div className="pointer-events-none relative z-20 mx-auto w-full max-w-[860px]">
          {jumpButton}
          <TypingIndicator spaceId={space.id} jobId={jobId} />
        </div>
        {voice.live ? (
          <div className="mx-auto w-full max-w-[860px] px-4 pt-1 sm:px-8">{voice.live}</div>
        ) : null}
        {subagent ? (
          <p className="mx-auto flex w-full max-w-[860px] items-center gap-2 px-4 py-3 text-ui text-ink-muted sm:px-8">
            <HarnessLogo id={harnessId} label={harnessLabel} className="size-4 shrink-0" />
            <span className="min-w-0 truncate">
              Run by {harnessLabel} inside{" "}
              {parentJobId ? (
                <Link
                  to={`/spaces/${space.id}/jobs/${parentJobId}`}
                  className="font-medium text-ink underline decoration-line underline-offset-2 hover:decoration-ink"
                >
                  {parent.data?.job.title ?? "its parent job"}
                </Link>
              ) : (
                "another job"
              )}
            </span>
            {job?.origin?.kind === "harness_subagent" && job.origin.supersededBy ? (
              <Link
                to={`/spaces/${space.id}/jobs/${job.origin.supersededBy}`}
                className="text-ink underline decoration-line underline-offset-2"
              >
                Open latest run
              </Link>
            ) : null}
          </p>
        ) : readOnlyForYou ? (
          <ReadOnlyJobNotice
            owner={owner}
            takeOver={
              mayTakeOver
                ? {
                    run: () => setTakingOver(true),
                    blocked: takeOverBlocked,
                  }
                : undefined
            }
            fork={
              can("jobs.fork") && rewind !== false
                ? {
                    run: () => void forkWhole(),
                    pending: fork.isPending,
                    blocked: archived
                      ? "Restore this job to fork it."
                      : turnActive
                        ? "Wait for the running turn to end, or ask a space admin to stop it."
                        : null,
                  }
                : undefined
            }
            stop={
              isAdmin && turnActive
                ? {
                    run: () =>
                      void stop
                        .mutateAsync({
                          jobId,
                        })
                        .catch(() => {}),
                    pending: stop.isPending,
                  }
                : undefined
            }
          />
        ) : (
          requestSlot(false, pageTop)
        )}
      </div>
      {signInDialog}
      {movingJob && job ? (
        <Suspense fallback={null}>
          <MoveJobDialog jobId={job.id} spaceId={job.spaceId} onClose={() => setMovingJob(false)} />
        </Suspense>
      ) : null}
      {takeOverDialog}
      {previewDialog}
      {voice.consent}
    </div>
  );
}
