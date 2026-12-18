import { useQueries, useQueryClient } from "@tanstack/react-query";
import type { DirectorStatus, Space } from "@turnpanel/api";
import { browserLiveEvent } from "@turnpanel/api/browser-live";
import { useCallback, useEffect, useState } from "react";
import { canUse, effectiveSpaceRole, useVisibleTools } from "../api/capabilities";
import type { ApiClient } from "../api/client";
import {
  toolKey,
  useApi,
  useRailMarkers,
  useStream,
  useStreamStatus,
  useStreamTopic,
  useTool,
} from "../api/hooks";
import { type Me, useSession } from "../auth/session";
import type { Notification } from "../inbox/notify";
import { pendingForYou } from "../jobs/pending";
import { mayAnswer } from "../jobs/status";
import { buildTranscript } from "../jobs/transcript";

export interface VoiceReview {
  key: string;
  kind: string;
  context: string;
  route: string;
  automationId?: string;
}

// Activity order puts every waiting job first, even when a newer job fills the recent list.
async function waitingJobs(api: ApiClient, space: string, signal: AbortSignal) {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.callTool(
      "jobs.list",
      { order: "activity", limit: 50, ...(cursor ? { cursor } : {}) },
      { space, signal },
    );
    for (const job of page.items) {
      if (job.status !== "waiting") return ids;
      if (!job.archivedAt && job.spaceId === space) ids.push(job.id);
    }
    cursor = page.next ?? undefined;
  } while (cursor);
  return ids;
}

// The latest light page pins every older unanswered request. Keep only safe navigation metadata.
async function jobReviews(
  api: ApiClient,
  me: Me,
  space: Pick<Space, "role" | "id" | "name">,
  jobId: string,
  director: boolean,
  visible: Set<string> | null,
  signal: AbortSignal,
) {
  const page = await api.callTool(
    "jobs.get",
    { jobId, latest: true, light: true, limit: 1 },
    { space: space.id, signal },
  );
  const { job } = page;
  if (job.archivedAt || job.id !== jobId || job.spaceId !== space.id) return null;
  const admin = effectiveSpaceRole(me, space) === "admin";
  const ctx = { me, space, visible };
  const answer = canUse("jobs.respond", ctx);
  const { snapshot } = buildTranscript([...(page.pinned ?? []), ...page.events]);
  const pending = pendingForYou(
    snapshot.items,
    {
      mayAnswer: (person) =>
        answer && (person ? person.id === me.id : mayAnswer(job, { personId: me.id, spaceAdmin: admin })),
    },
    {
      personId: me.id,
      mayInstall: canUse("apps.install", ctx),
      mayCleanup: canUse("requests.cleanup", ctx) && (admin || job.ownerId === me.id),
    },
  );
  const items = pending.map((item) => {
    const [kind, id] =
      item.type === "approval"
        ? (["Approval", item.approvalId] as const)
        : item.type === "question"
          ? (["Question", item.questionId] as const)
          : item.type === "elicitation"
            ? (["Input", item.elicitationId] as const)
            : (["Request", item.requestId] as const);
    const path = director
      ? "/director/chat"
      : `/spaces/${encodeURIComponent(space.id)}/jobs/${encodeURIComponent(jobId)}`;
    return {
      key: JSON.stringify([space.id, jobId, id]),
      kind,
      ...(item.type === "request" && item.request.kind === "automation_consent"
        ? { automationId: JSON.stringify([space.id, item.request.automationId]) }
        : {}),
      context: director ? "Director" : space.name,
      route: `${path}?request=${encodeURIComponent(id)}`,
    };
  });
  return { spaceId: space.id, jobId, after: page.to ?? job.lastSeq, items };
}

// Only a delivered handoff for this person can identify a candidate. The browser state decides
// whether it still waits. Pause pictures immediately, never take control or retain page contents.
function useHandoffs(spaces: Space[], notices: Notification[], connected: boolean) {
  const stream = useStream();
  const [active, setActive] = useState<Record<string, string | undefined>>({});
  const candidates = new Map<string, { jobId: string; id: string }>();
  for (const n of notices) {
    if (
      n.kind !== "job.browser_handoff" ||
      n.source?.kind !== "job" ||
      !n.source.id ||
      !n.spaceId ||
      candidates.has(n.spaceId)
    )
      continue;
    if (spaces.some((s) => s.id === n.spaceId)) candidates.set(n.spaceId, { jobId: n.source.id, id: n.id });
  }
  // Do not attach a browser viewer for a historical notification from an idle job.
  const api = useApi();
  const checks = useQueries({
    queries: Array.from(candidates, ([space, { jobId }]) => ({
      queryKey: ["voice-handoff", space, jobId, candidates.get(space)?.id],
      retry: false,
      gcTime: 0,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const { items } = await api.callTool("jobs.list", { ids: [jobId] }, { space, signal });
        return items.some((j) => j.id === jobId && (j.status === "running" || j.status === "waiting"))
          ? space
          : null;
      },
    })),
  });
  const targets = JSON.stringify(
    checks.flatMap((check) => (check.isSuccess && check.data ? [check.data] : [])),
  );
  useEffect(() => {
    if (!stream || !connected) return;
    const channels = (JSON.parse(targets) as string[]).map((spaceId) => {
      const update = (jobId?: string) =>
        setActive((old) => (old[spaceId] === jobId ? old : { ...old, [spaceId]: jobId }));
      let paused = false;
      const ch = stream.open(`browser:${spaceId}`, {
        onEvent: (raw) => {
          const state = browserLiveEvent.safeParse(raw).data;
          if (state?.type !== "state") return;
          if (!paused) ch.input({ type: "pause", paused: true });
          paused = true;
          update(state.canControl ? state.handoff?.jobId : undefined);
        },
        onError: () => update(),
        onBinary: () => {},
      });
      return ch;
    });
    return () => {
      for (const ch of channels) ch.close();
      setActive({});
    };
  }, [stream, targets, connected]);
  return spaces.flatMap((space) => {
    const n = candidates.get(space.id);
    if (!n || active[space.id] !== n.jobId) return [];
    return [
      {
        key: JSON.stringify(["handoff", space.id, n.id]),
        kind: "Browser handoff",
        context: space.name,
        route: `/spaces/${encodeURIComponent(space.id)}/jobs/${encodeURIComponent(n.jobId)}?handoff=${encodeURIComponent(n.jobId)}`,
      },
    ];
  });
}

export function useVoiceReviews(status: DirectorStatus) {
  const me = useSession().data;
  const api = useApi();
  const visible = useVisibleTools();
  const markers = useRailMarkers();
  const spaces = useTool("spaces.list", {});
  const reachable = spaces.isSuccess ? spaces.data.items.filter((s) => !s.archivedAt) : [];
  const client = useQueryClient();
  const connection = useStreamStatus();
  const refresh = useCallback(
    (spaceId?: string) => {
      void client.invalidateQueries({
        queryKey: spaceId ? ["voice-reviews", me?.id, spaceId] : ["voice-reviews", me?.id],
      });
    },
    [client, me?.id],
  );
  useStreamTopic("workspace:notifications", undefined, (raw) => {
    const event = raw as { notification?: Notification };
    if (event?.notification?.personId === me?.id && event?.notification?.spaceId)
      refresh(event.notification.spaceId);
  });
  useStreamTopic("workspace:rail", undefined, (raw) => {
    const event = raw as { spaceId?: string; attention?: number };
    if (event?.spaceId && event.attention !== undefined) refresh(event.spaceId);
  });
  useEffect(() => {
    if (connection === "open") {
      refresh();
      void client.invalidateQueries({ queryKey: ["tool", "notifications.list"] });
      void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
      void client.invalidateQueries({ queryKey: ["tool", "inbox.tasks.list"] });
      void client.invalidateQueries({ queryKey: ["tool", "director.work"] });
    }
  }, [connection, refresh, client]);
  useEffect(() => {
    if (status.spaceId) refresh(status.spaceId);
  }, [status.spaceId, status.attention, refresh]);
  const options = { retry: false, gcTime: 0, refetchInterval: 15000 };
  const notices = useTool(
    "notifications.list",
    { priority: "urgent", limit: 200, unreadOnly: false },
    { staleTime: 0, retry: false },
  );
  const personal = notices.isSuccess ? notices.data.items.filter((n) => n.personId === me?.id) : [];
  // Rail counts are local to a node. Seed every reachable space once, even with a quiet
  // Inbox. Only spaces signalling attention need regular polling between stream events.
  const lists = useQueries({
    queries: reachable.map((space) => ({
      ...options,
      refetchInterval: markers[space.id]?.attention ? 15000 : false,
      queryKey: ["voice-reviews", me?.id, space.id, "waiting"],
      queryFn: ({ signal }: { signal: AbortSignal }) => waitingJobs(api, space.id, signal),
    })),
  });
  const jobs: { space: Pick<Space, "role" | "id" | "name">; jobId: string; director: boolean }[] = [];
  for (const [i, list] of lists.entries()) {
    const space = reachable[i];
    if (space && list.isSuccess)
      for (const jobId of new Set(list.data)) jobs.push({ space, jobId, director: false });
  }
  const work = useTool("director.work", {}, { staleTime: 10000, refetchInterval: 30000, retry: false });
  const known = new Set(jobs.map((j) => j.jobId));
  // Consent links can point to a request in an otherwise idle job. Never navigate a stored
  // notification link directly. Its job must still return a matching actionable request.
  const consents = useTool(
    "notifications.list",
    { priority: "important", limit: 200, unreadOnly: false },
    { retry: false },
  );
  for (const n of consents.isSuccess ? consents.data.items : []) {
    if (n.personId !== me?.id || n.kind !== "automation.consent") continue;
    const match = /^\/spaces\/([\w-]+)\/jobs\/([\w-]+)\?request=[\w-]+$/.exec(n.link?.route ?? "");
    const jobId = match?.[2];
    const space = reachable.find((s) => s.id === n.spaceId && s.id === match?.[1]);
    if (space && jobId && !known.has(jobId)) {
      known.add(jobId);
      jobs.push({ space, jobId, director: false });
    }
  }
  // A delegated helper can be waiting even when its parent is not. Recheck the actual job.
  for (const row of work.isSuccess ? work.data.items : []) {
    const space = reachable.find((s) => s.id === row.spaceId);
    if (!space) continue;
    for (const { jobId } of row.waiting)
      if (!known.has(jobId)) {
        known.add(jobId);
        jobs.push({ space, jobId, director: false });
      }
  }
  if (
    status.spaceId &&
    status.jobId &&
    (status.attention > (status.serviceReviews?.length ?? 0) ||
      personal.some((n) => n.request?.jobId === status.jobId))
  )
    jobs.push({
      space: { id: status.spaceId, name: "Director", role: "admin" },
      jobId: status.jobId,
      director: true,
    });
  const results = useQueries({
    queries: me
      ? jobs.map(({ space, jobId, director }) => ({
          ...options,
          refetchInterval: (query: {
            state: { data: Awaited<ReturnType<typeof jobReviews>> | undefined };
          }) => (query.state.data?.items.length ? 15000 : false),
          queryKey: [
            "voice-reviews",
            me.id,
            space.id,
            "job",
            jobId,
            me.role,
            space.role,
            visible?.has("jobs.respond"),
            visible?.has("apps.install"),
            visible?.has("requests.cleanup"),
          ],
          queryFn: ({ signal }: { signal: AbortSignal }) =>
            jobReviews(api, me, space, jobId, director, visible, signal),
        }))
      : [],
  });
  const stream = useStream();
  const watched = JSON.stringify(
    results.flatMap((q) =>
      q.isSuccess && q.data?.items.length ? [[q.data.spaceId, q.data.jobId, q.data.after]] : [],
    ),
  );
  useEffect(() => {
    if (!stream || !me) return;
    const off = (JSON.parse(watched) as [string, string, number][]).map(([spaceId, id, after]) =>
      stream.subscribe(`job:${id}`, after, (raw) => {
        const kind = (raw as { kind?: string } | null)?.kind;
        if (kind && /^(approval|question|elicitation|request)\./.test(kind)) refresh(spaceId);
      }),
    );
    return () => {
      for (const stop of off) stop();
    };
  }, [stream, watched, refresh, me]);
  const tasks = useTool(
    "inbox.tasks.list",
    { status: "needs_action", limit: 200 },
    { retry: false, refetchInterval: 15000 },
  );
  const items: VoiceReview[] = results.flatMap((q) => (q.isSuccess && q.data ? q.data.items : []));
  items.push(
    ...useHandoffs(
      reachable.filter((s) => markers[s.id]?.running || markers[s.id]?.attention),
      personal,
      connection === "open",
    ),
  );
  const authorizations = useAuthorizations(
    reachable,
    me,
    visible,
    consents.isSuccess ? consents.data.items : [],
  );
  for (const authorization of authorizations) {
    if (
      !authorization.automationId ||
      !items.some((item) => item.automationId === authorization.automationId)
    )
      items.push(authorization);
  }
  for (const review of status.serviceReviews ?? []) {
    const space = reachable.find((s) => s.id === review.spaceId);
    if (!space || !me || !canUse("services.reviewUpdate", { me, space, visible })) continue;
    items.push({
      key: JSON.stringify(["service", space.id, review.serviceId, review.proposalId]),
      kind: "Service update",
      context: space.name,
      route: `/spaces/${encodeURIComponent(space.id)}/automations/services/${encodeURIComponent(review.serviceId)}?proposal=${encodeURIComponent(review.proposalId)}`,
    });
  }
  if (tasks.isSuccess)
    for (const task of tasks.data.items) {
      const space = reachable.find((s) => s.id === task.spaceId);
      if (
        task.resolvedAt ||
        task.personId !== me?.id ||
        task.status !== "needs_action" ||
        (task.spaceId && !space)
      )
        continue;
      items.push({
        key: JSON.stringify(["task", task.id]),
        kind: `Inbox ${task.kind}`,
        context: space?.name ?? "Action board",
        route: `/inbox?task=${encodeURIComponent(task.id)}`,
      });
    }
  return { personId: me?.id, items };
}

// Only the underlying list can tell us who the pending authorization belongs to.
function useAuthorizations(
  spaces: Space[],
  me: Me | null | undefined,
  visible: Set<string> | null,
  notices: Notification[],
) {
  const api = useApi();
  const overview = useTool(
    "director.overview",
    { limit: 100 },
    { staleTime: 30000, refetchInterval: 60000, retry: false },
  );
  const needs = (kind: "services" | "automations") =>
    spaces.filter((space) => {
      const summary = overview.data?.spaces.find((s) => s.id === space.id);
      return (
        summary?.more.includes(kind) ||
        summary?.resources.some((r) => r.kind === kind && r.status === "needs_consent")
      );
    });
  const services = needs("services");
  const automations = needs("automations");
  const person = useTool("people.me", {}, { enabled: !!automations.length });
  const serviceLists = useQueries({
    queries: services.map((space) => ({
      queryKey: toolKey("services.list", space.id, {}),
      retry: false,
      refetchInterval: 15000,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.callTool("services.list", {}, { space: space.id, signal }),
    })),
  });
  const automationLists = useQueries({
    queries: automations.map((space) => ({
      queryKey: toolKey("automations.list", space.id, {}),
      retry: false,
      refetchInterval: 15000,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.callTool("automations.list", {}, { space: space.id, signal }),
    })),
  });
  const items: VoiceReview[] = [];
  if (!me) return items;
  for (const [i, list] of serviceLists.entries()) {
    const space = services[i];
    if (!space || !list.isSuccess || !canUse("services.consent", { me, space, visible })) continue;
    for (const { id, authorization: a } of list.data.items) {
      if (a.state !== "pending" || a.personId !== me.id) continue;
      items.push({
        key: JSON.stringify(["service-consent", space.id, id, a.revision]),
        kind: "Service access",
        context: space.name,
        route: `/spaces/${encodeURIComponent(space.id)}/automations/services/${encodeURIComponent(id)}?consent=${encodeURIComponent(a.revision)}`,
      });
    }
  }
  for (const [i, list] of automationLists.entries()) {
    const space = automations[i];
    if (
      !space ||
      !list.isSuccess ||
      !canUse("automations.consent", { me, space, visible }) ||
      person.data?.person.id !== me.id
    )
      continue;
    for (const a of list.data.items) {
      if (a.runAs !== person.data.person.shortId || a.consented !== false || a.status !== "needs_consent")
        continue;
      const notice = notices.find(
        (n) =>
          n.personId === me.id &&
          n.spaceId === space.id &&
          n.kind === "automation.consent" &&
          n.source.id === a.id,
      );
      items.push({
        key: JSON.stringify(["automation", space.id, a.id, notice?.id]),
        automationId: JSON.stringify([space.id, a.id]),
        kind: "Automation access",
        context: space.name,
        route: `/spaces/${encodeURIComponent(space.id)}/automations?consent=${encodeURIComponent(a.id)}`,
      });
    }
  }
  return items;
}
