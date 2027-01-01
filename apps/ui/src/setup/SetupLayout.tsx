import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Navigate, Outlet, useLocation, useNavigate } from "react-router";
import { useApi, useTool, useToolMutation } from "../api/hooks";
import { signInHere } from "../auth/personal";
import { isAdminRole, useSession } from "../auth/session";
import { OnboardingShell, type ProgressStep, StepList, StepProgress } from "../design/onboarding";
import { usableModel } from "../models/availability";
import { SetupContext, type SetupState } from "./context";
import { SandboxDownload } from "./ImageDownload";
import {
  answeredElsewhere,
  isStepId,
  isVariant,
  journeyOf,
  readMarks,
  readPicked,
  readReplay,
  readReplayVariant,
  type StepId,
  type StepStatus,
  setupPath,
  type Variant,
  wordsOf,
  writeMark,
  writePicked,
  writeReplay,
} from "./steps";

/** The pages that lay out cards or rows and want more room than a form. */
const WIDE: ReadonlySet<StepId> = new Set([
  "welcome",
  "agents",
  "first-space",
  "sign-in",
  "harnesses",
  "models",
  "done",
]);

/**
 * The frame around every /setup page: it asks the server where setup stands (owner, machine, email, access,
 * models, first space, people, v1) so a reload resumes in the right place, keeps the quiet progress row, and
 * keeps people out of pages that cannot work yet (no account, or not signed in). Which pages there are depends
 * on the variant (screens.md section 3): the workspace's own, or the one a replay previews.
 */
export function SetupLayout() {
  const api = useApi();
  const client = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const [marks, setMarks] = useState(readMarks);
  const [replayMarks, setReplayMarks] = useState(() => readReplay(location.search));
  const [picked, setPickedState] = useState<string[]>(readPicked);
  const replay = replayMarks !== null;
  const status = useQuery({
    queryKey: ["setup-status"],
    queryFn: ({ signal }) =>
      api.getJson<{ needsOwner: boolean; ownerMadeElsewhere?: boolean; variant?: Variant } | null>(
        "/api/v1/setup",
        signal,
      ),
    retry: false,
  });
  const session = useSession();
  const segment = location.pathname.split("/")[2];
  const current = isStepId(segment) ? segment : undefined;
  const ownerExists = status.data ? !status.data.needsOwner : false;
  const me = session.data ?? null;
  const admin = me ? isAdminRole(me.role) : false;
  const ready = admin;
  const machine = useTool("machine.get", {}, { enabled: ready });
  const settings = useTool("settings.get", {}, { enabled: ready });

  const spaces = useTool("spaces.list", {}, { enabled: ready });
  const people = useTool("people.list", {}, { enabled: ready });
  const detect = useTool("import.detect", {}, { enabled: ready });
  const importStatus = useTool("import.status", {}, { enabled: ready && detect.data?.found === true });
  // A signed-in admin's progress is the organization's, kept on the server so it resumes on any device.
  const onboarding = useTool("onboarding.get", {}, { enabled: ready });
  const { mutate: markStep } = useToolMutation("onboarding.set", {
    onSuccess: () => void client.invalidateQueries({ queryKey: ["tool", "onboarding.get"] }),
  });
  const saved = useMemo(
    () => ({ ...marks, ...(onboarding.data?.steps ?? {}) }) as Partial<Record<StepId, "done" | "skipped">>,
    [marks, onboarding.data],
  );

  const firstSpace = spaces.data?.items.find((s) => s.kind === "regular" || s.kind === "local") ?? null;
  const computer = spaces.data?.items.find((s) => s.kind === "super") ?? null;
  const target = firstSpace ?? computer;
  const models = useTool("models.list", { spaceId: target?.id }, { enabled: ready && !!target });
  const found = detect.data?.found === true;
  const ownVariant = machine.data?.variant ?? status.data?.variant;
  const previewing = replay ? readReplayVariant() : null;
  const variant: Variant = previewing ?? (isVariant(ownVariant) ? ownVariant : "server");
  // Personal has no account to make: the app asks for the owner's session by itself, from the first page on, so
  // the v1 import (which needs a session to look for v1) is already in the journey when Welcome moves on.
  const ownPersonal = ownVariant === "personal";
  const early = current === undefined;
  const needsSession = ownPersonal && !early && !session.isPending && !me;
  const [sessionRefused, setSessionRefused] = useState(false);
  useEffect(() => {
    if (!needsSession) return;
    let live = true;
    void signInHere(api, { setupFirst: false }).then((outcome) => {
      if (live && outcome !== "reloading") setSessionRefused(true);
    });
    return () => {
      live = false;
    };
  }, [needsSession, api]);

  const done = (flag: boolean | undefined): StepStatus | null => (flag ? "done" : null);
  const ownerMadeElsewhere = ownerExists && status.data?.ownerMadeElsewhere === true;
  const serverSays: Record<StepId, StepStatus | null> = {
    // An owner made here saw Welcome before their account page; one made elsewhere (a TurnPanel Cloud computer)
    // starts here, so Welcome is their first page, with the organization's name, logo and colours.
    welcome: ownerMadeElsewhere ? null : done(ownerExists),
    owner: done(ownerExists),
    machine: done(Boolean(machine.data?.baseImage.current)),
    email: done(settings.data?.email.configured),
    reaching: done(settings.data && settings.data.https.mode !== "off"),
    models: done(!!models.data?.items.some(usableModel)),
    agents: done(Boolean(firstSpace)),
    "first-space": done(Boolean(firstSpace)),
    "sign-in": null,
    // A model for pi is a connected agent anyone can use; other sign-ins are each person's own, so the page's mark says.
    harnesses: done(!!models.data?.items.some(usableModel)),
    invite: done((people.data?.items.length ?? 0) > 1),
    import: done(detect.data?.alreadyImported || importStatus.data?.state === "complete"),
    done: null,
  };
  const ids = journeyOf(variant, {
    v1Found: found,
  });
  // Pages the deployment has already answered are left out (screens.md section 3.2): an owner `turnpanel setup` made,
  // a machine someone else looks after, and reaching or email the server's configuration manages.
  const answered = {
    managed: new Set((settings.data?.managed ?? []).map((m) => m.key)),
    ownerMadeElsewhere,
    machineManaged: machine.data?.managed === true,
  };
  // Replaying, the owner page is left out (there is an owner) and only this replay's own progress counts.
  const steps = ids
    .filter((id) => !(replay && id === "owner"))
    .filter((id) => !answeredElsewhere(id, answered))
    .map((id) => {
      const words = wordsOf(id, variant);
      return {
        id,
        label: words.label,
        skippable: words.skippable,
        status: replay
          ? (replayMarks?.[id] ?? ("todo" as StepStatus))
          : (serverSays[id] ?? saved[id] ?? ("todo" as StepStatus)),
      };
    });

  const open = useCallback(
    (id: StepId | null, then?: string) => {
      if (id) return navigate(setupPath(id), { replace: false });
      // The last page ends a replay.
      writeReplay(null);
      setReplayMarks(null);
      if (then) return navigate(then);
      if (firstSpace) return navigate(`/spaces/${firstSpace.id}/jobs/new`);
      return navigate("/");
    },
    [navigate, firstSpace],
  );

  const record = useCallback(
    (id: StepId, result: "done" | "skipped") => {
      if (replay) {
        const next = { ...(replayMarks ?? {}), [id]: result };
        writeReplay(next);
        setReplayMarks(next);
      } else {
        setMarks(writeMark(id, result));
        if (admin) markStep({ step: id, status: result });
      }
    },
    [replay, replayMarks, admin, markStep],
  );

  const state: SetupState = useMemo(
    () => ({
      variant,
      steps,
      me,
      ownerExists,
      firstSpace,
      computer,
      picked,
      setPicked: (ids) => {
        writePicked(ids);
        setPickedState(ids);
      },
      skipCost: (id) => wordsOf(id, variant).skipCost,
      advance: (from, result, then) => {
        record(from, result);
        void client.invalidateQueries({ queryKey: ["tool"] });
        const at = steps.findIndex((s) => s.id === from);
        open(steps[at + 1]?.id ?? null, then);
      },
      back: (from) => {
        const at = steps.findIndex((s) => s.id === from);
        open(steps[Math.max(0, at - 1)]?.id ?? "welcome");
      },
      mark: record,
      isLast: (id) => steps[steps.length - 1]?.id === id,
      replay,
    }),
    [variant, steps, me, ownerExists, firstSpace, computer, picked, client, open, replay, record],
  );

  if (
    status.isPending ||
    session.isPending ||
    (needsSession && !sessionRefused) ||
    (ready &&
      (detect.isPending ||
        spaces.isPending ||
        (!current && !!target && models.isPending) ||
        machine.isPending ||
        settings.isPending ||
        onboarding.isPending))
  ) {
    return (
      <OnboardingShell>
        <div role="status" aria-busy="true" aria-label="Loading setup" className="flex flex-col gap-4">
          <span className="skeleton h-9 w-2/3" />
          <span className="skeleton h-5 w-full" />
          <span className="skeleton h-5 w-4/5" />
        </div>
      </OnboardingShell>
    );
  }

  // Without an owner only the first pages can work; with one, signing in comes first.
  if (!ownerExists && !ownPersonal && current && current !== "welcome" && current !== "owner") {
    return <Navigate to={setupPath("welcome")} replace />;
  }
  if (!me && ((ownerExists && !(ownPersonal && early)) || (ownPersonal && !early))) {
    return <Navigate to={`/sign-in?next=${encodeURIComponent(location.pathname)}`} replace />;
  }
  if (me && !admin) return <Navigate to="/" replace />;

  // /setup itself resumes at the first page the server and this browser say is still open. The closing page is
  // never a place to resume to: a workspace with everything done goes to its first space.
  if (!current) {
    const resume =
      ownerExists && !replay ? steps.find((s) => s.id !== "done" && s.status === "todo")?.id : "welcome";
    // Everything done or skipped but not finished: the closing page, where they left off, when this setup was walked
    // here (pages recorded) or there is no space to go to, so `/` (which brings an admin back here until setup is
    // finished) never sends them round in a circle.
    const walked = Object.keys(onboarding.data?.steps ?? {}).length > 0;
    const closing =
      ownerExists &&
      !replay &&
      (walked || !firstSpace) &&
      saved.done !== "done" &&
      steps.some((s) => s.id === "done");
    return resume ? (
      <Navigate to={setupPath(resume, location.search)} replace />
    ) : closing ? (
      <Navigate to={setupPath("done", location.search)} replace />
    ) : firstSpace ? (
      <Navigate to={`/spaces/${firstSpace.id}/jobs/new`} replace />
    ) : (
      <Navigate to="/" replace />
    );
  }

  // An old link to a page this journey does not have opens the next page that is.
  if (!steps.some((s) => s.id === current)) {
    const order = [
      "welcome",
      "owner",
      "import",
      "machine",
      "reaching",
      "email",
      "agents",
      "first-space",
      "sign-in",
      "harnesses",
      "models",
      "invite",
      "done",
    ] as const;
    const after = order.slice(order.indexOf(current) + 1).find((id) => steps.some((s) => s.id === id));
    return <Navigate to={setupPath(after ?? "welcome")} replace />;
  }

  // Welcome counts as a step where it asks something (the organization's name, for an owner made elsewhere).
  const progress: ProgressStep[] = steps
    .filter((s) => s.id !== "welcome" || ownerMadeElsewhere)
    .map((s) => ({
      id: s.id,
      label: s.label,
      state: s.id === current ? "current" : s.status === "todo" ? "todo" : s.status,
    }));

  const copy = wordsOf(current, variant);

  return (
    <SetupContext.Provider value={state}>
      <OnboardingShell
        pageKey={current}
        width={WIDE.has(current) ? "lg" : "md"}
        brand={{ headline: copy.headline, text: copy.blurb }}
        steps={<StepList steps={progress} />}
        // The sandbox download (the base image, which starts by itself) shows under every page once there is an
        // account, so it is ready by the time the first space is made; the machine page shows its own.
        status={ready && !replay && current !== "machine" ? <SandboxDownload /> : undefined}
        progress={
          current === "welcome" && !ownerMadeElsewhere ? undefined : (
            <StepProgress steps={progress} showTotal={ownerExists && Boolean(me)} />
          )
        }
      >
        <Outlet />
      </OnboardingShell>
    </SetupContext.Provider>
  );
}
