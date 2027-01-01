import { useQueryClient } from "@tanstack/react-query";
import type { Job, Space } from "@turnpanel/api";
import { useEffect, useMemo } from "react";
import { useNavigate } from "react-router";
import { toolKey, useTool } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { useSession } from "../auth/session";
import { useJobCommands } from "../composer/job-commands";
import { useJobComposerSlots } from "../composer/job-slots";
import { Button } from "../design/button";
import { myLogin } from "../harnesses/harness";
import { SignInFirst } from "../harnesses/SignInFirst";
import { LongContextWarning } from "../models/LongContextWarning";
import { onHost } from "../spaces/HostMarker";
import { useDirectorVoice } from "../voice/DirectorVoice";
import { usePreferences } from "../workspace/preferences";
import { Composer, type ComposerCapabilities } from "./Composer";
import { DirectorProgress } from "./DirectorProgress";
import { resumeContext } from "./resume-context";
import type { Snapshot, TranscriptStore } from "./transcript";

type HarnessInfo = ToolOutput<"harnesses.list">["items"][number];

/** When the turn now running began, in milliseconds: the newest turn that hasn't ended. */
export function runStartedAt(turns: Snapshot["turns"], active: boolean): number | null {
  if (!active) return null;
  const open = Object.values(turns)
    .filter((t) => t.endedAt === undefined)
    .map((t) => Date.parse(t.startedAt))
    .filter(Number.isFinite);
  return open.length > 0 ? Math.max(...open) : null;
}

/**
 * The composer of an open job: v1's composer with this job's model, permission mode, working folder and
 * harness capabilities wired into its controls row, and a working dock while a turn runs.
 */
export function JobComposer({
  space,
  jobId,
  job,
  harness,
  harnessLabel,
  signInScope = "person",
  snapshot,
  store,
  turnActive,
  archived,
  canAct,
  onSend,
  onStop,
  onSignIn,
  onRestore,
  bare = false,
}: {
  space: Space;
  jobId: string;
  job: Job | null | undefined;
  harness: HarnessInfo | undefined;
  harnessLabel: string;
  /** Where the harness's sign-in counts: a person's counts everywhere, Cursor's per space. */
  signInScope?: "person" | "space";
  snapshot: Snapshot;
  store?: TranscriptStore;
  turnActive: boolean;
  archived: boolean;
  canAct: boolean;
  onSend: React.ComponentProps<typeof Composer>["onSend"];
  onStop: () => Promise<unknown>;
  /** Opens the harness's sign-in, offered in place of the composer when the harness says the person is signed out. */
  onSignIn?: () => void;
  /** Restores the archived job, where the person may. */
  onRestore?: React.ComponentProps<typeof Composer>["onRestore"];
  /** Only the field, attach and send, for a small space (a compact chat in an app): no model, mode or folder controls. */
  bare?: boolean;
}) {
  const voice = useDirectorVoice();
  const me = useSession().data;
  const { preferences } = usePreferences();
  const navigate = useNavigate();
  const client = useQueryClient();
  const capabilities: ComposerCapabilities = useMemo(
    () => ({
      steering: harness?.capabilities.steering ?? false,
      compaction: harness?.capabilities.compaction ?? false,
      modelSwitch: harness?.capabilities.modelSwitch ?? false,
      images: harness?.capabilities.images ?? false,
      nativeSkills: harness?.capabilities.nativeSkills ?? false,
    }),
    [harness],
  );
  const harnessId = snapshot.harness ?? job?.harness ?? "";
  const newJobHref = `/spaces/${space.id}/jobs/new`;
  const model = snapshot.model ?? job?.model ?? null;
  const slots = useJobComposerSlots({
    space,
    spaceId: space.id,
    jobId,
    harness,
    capabilities,
    model,
    modelOptions: snapshot.model ? (snapshot.modelOptions ?? undefined) : job?.modelOptions,
    permissionMode: snapshot.permissionMode ?? job?.permissionMode,
    workdir: job?.workdir,
    canAct,
    ownJob: Boolean(me && job?.ownerId === me.id),
    newJobHref,
  });
  // The "/" menu: the harness's commands and TurnPanel's, with this job's controls (harnesses.md section 10).
  const commands = useJobCommands({
    space,
    jobId,
    job,
    harness,
    snapshot,
    turnActive,
    canAct,
    ownJob: Boolean(me && job?.ownerId === me.id),
    onStop,
  });
  const startedAt = runStartedAt(snapshot.turns, snapshot.turnActive);
  // Only TurnPanel's own models say how big they are; a harness's own model is not judged.
  const ownModels = harness?.capabilities.anyModel === true && model !== null;
  const models = useTool("models.list", { spaceId: space.id }, { enabled: ownModels, staleTime: 60_000 });
  const entry = ownModels ? models.data?.items.find((m) => m.id === model) : undefined;
  // The last turn ended because the harness wasn't signed in; the list may not know yet, so it is asked again.
  const lastEnd = snapshot.items.findLast((i) => i.type === "turnEnd");
  const failedOnSignIn = lastEnd?.type === "turnEnd" && lastEnd.error?.code === "auth_required";
  useEffect(() => {
    if (failedOnSignIn) void client.invalidateQueries({ queryKey: toolKey("harnesses.list", space.id) });
  }, [failedOnSignIn, client, space.id]);
  // Only a harness that answered "signed out" says so here; a state never checked stays quiet.
  const state = harness && me ? myLogin(harness, me.id)?.state : undefined;
  const signedOut =
    harness !== undefined &&
    harness.loginFlow !== "none" &&
    me != null &&
    (state === "signed_out" || (failedOnSignIn && state !== "signed_in"));
  const messages = snapshot.items.filter((i) => i.type === "user" || i.type === "assistant").length;
  // A message sent now declines the open question and reaches the harness as the reply (jobs.md §4).
  const questionOpen =
    capabilities.steering &&
    Boolean(me && job?.ownerId === me.id) &&
    snapshot.items.some((i) => (i.type === "question" || i.type === "elicitation") && !i.resolved);
  // Signed out, a message would only fail: the sign-in takes the composer's place until it's done.
  if (signedOut && onSignIn && !archived && canAct)
    return (
      <div className="mx-auto w-full max-w-[860px] px-4 pb-4 sm:px-8">
        <SignInFirst
          harnessLabel={harnessLabel}
          where={signInScope === "space" ? "in this space" : "in every space"}
          action={
            <Button variant="primary" onClick={onSignIn}>
              Sign in to {harnessLabel}
            </Button>
          }
        />
      </div>
    );
  return (
    <>
      {bare ? null : (
        <LongContextWarning model={entry} messages={messages} onNewJob={() => navigate(newJobHref)} />
      )}
      <Composer
        spaceId={space.id}
        harnessLabel={harnessLabel}
        capabilities={capabilities}
        turnActive={turnActive}
        archived={archived}
        canAct={canAct}
        placeholder={
          questionOpen
            ? "Or reply here instead of answering…"
            : space.kind === "director" && !turnActive
              ? "Message Director…"
              : undefined
        }
        hostNode={onHost(space) ? space.homeNodeName : undefined}
        newJobHref={newJobHref}
        draftKey={`job:${jobId}`}
        // A request taking the composer's place mid-turn, or a trip to another job, keeps what is attached.
        preserveAttachments
        run={{
          progress:
            space.kind === "director" && turnActive ? (
              <DirectorProgress snapshot={snapshot} store={store} onStop={onStop} />
            ) : undefined,
          startedAt,
          model,
          headline: snapshot.modelLoading ? `Loading ${snapshot.modelLoading.model}` : null,
        }}
        slots={bare ? {} : slots}
        voice={
          // With the organization switch off there is nothing to start here, so the circle stays Send.
          !bare && !voice.off && voice.start
            ? { start: voice.start, active: voice.active, blocked: null, label: "Talk to Director" }
            : undefined
        }
        beforeSendWarning={() => resumeContext(harnessId, snapshot, Date.now())?.warning ?? null}
        onNewJob={() => navigate(newJobHref)}
        onSend={onSend}
        onStop={onStop}
        onRestore={onRestore}
        echoes
        suggestions={snapshot.suggestions}
        prefillSuggestions={preferences.prefillSuggestions}
        harnessCommands={commands.harnessCommands}
        commandsKnown={commands.known}
        turnpanelCommands={bare ? undefined : commands.turnpanel}
      />
    </>
  );
}
