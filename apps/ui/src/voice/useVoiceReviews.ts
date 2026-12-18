import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, type DirectorStatus, type Space } from "@turnpanel/api";
import { useCallback, useEffect, useState } from "react";
import { canUse, useVisibleTools } from "../api/capabilities";
import { toolKey, useApi, useStream, useStreamStatus, useStreamTopic, useTool } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { type Me, useSession } from "../auth/session";
import type { Notification } from "../inbox/notify";

export interface VoiceReview {
  key: string;
  kind: string;
  context: string;
  route: string;
  automationId?: string;
}

const reviewControls = {
  approval: ["Approval", "jobs.respond"],
  question: ["Question", "jobs.respond"],
  elicitation: ["Input", "jobs.respond"],
  handoff: ["Browser handoff", "jobs.respond"],
  app_install: ["Request", "apps.install"],
  job_cleanup: ["Request", "requests.cleanup"],
  automation_consent: ["Request", "automations.consent"],
  director_confirm: ["Request", "jobs.respond"],
} as const;

function deniedAccess(error: unknown) {
  return error instanceof ApiError && ["forbidden", "not_found", "unauthenticated"].includes(error.code);
}

// A failed refresh is not a resolution. An explicit access denial must also evict the old
// result so that a later network error cannot make it visible again.
async function authorized<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch (error) {
    if (deniedAccess(error)) return null;
    throw error;
  }
}

export function useVoiceReviews(status: DirectorStatus) {
  const me = useSession().data;
  const api = useApi();
  const visible = useVisibleTools();
  const spaces = useTool("spaces.list", {});
  const reachable = deniedAccess(spaces.error) ? [] : (spaces.data?.items.filter((s) => !s.archivedAt) ?? []);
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
    const event = raw as { type?: string; notification?: Notification };
    if (event.type === "inbox.tasks.changed") refresh("inbox");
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
      void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
    }
  }, [connection, refresh, client]);
  useEffect(() => {
    if (status.spaceId) refresh(status.spaceId);
  }, [status.spaceId, status.attention, refresh]);
  const options = { retry: false, gcTime: 0, refetchInterval: 15000 };
  const targets: Pick<Space, "id" | "name" | "role">[] = [...reachable];
  if (status.spaceId && status.jobId && !targets.some((s) => s.id === status.spaceId))
    targets.push({ id: status.spaceId, name: "Director", role: "admin" });
  const results = useQueries({
    queries: me
      ? targets.map((space) => ({
          ...options,
          queryKey: ["voice-reviews", me.id, space.id, me.role, space.role],
          queryFn: ({ signal }: { signal: AbortSignal }) =>
            authorized(() => api.callTool("requests.pending", {}, { space: space.id, signal })),
          refetchInterval: (q: { state: { data: ToolOutput<"requests.pending"> | null | undefined } }) =>
            q.state.data?.items.length || q.state.data?.proposals?.length ? 15000 : 60000,
        }))
      : [],
  });
  const items: VoiceReview[] = [];
  const jobs = new Map<string, [string, string, number]>();
  const denied = new Set<string>();
  for (const [i, result] of results.entries()) {
    const space = targets[i];
    if (!space || !me) continue;
    if (result.data === null) denied.add(space.id);
    for (const review of result.data?.proposals ?? []) {
      if (!canUse("services.reviewUpdate", { me, space, visible })) continue;
      items.push({
        key: JSON.stringify(["service", space.id, review.serviceId, review.proposalId]),
        kind: "Service update",
        context: space.name,
        route: `/spaces/${encodeURIComponent(space.id)}/automations/services/${encodeURIComponent(review.serviceId)}?proposal=${encodeURIComponent(review.proposalId)}`,
      });
    }
    const director = space.id === status.spaceId;
    for (const { kind, id, jobId, lastSeq, automationId } of result.data?.items ?? []) {
      const [label, control] = reviewControls[kind];
      if (!canUse(control, { me, space, visible })) continue;
      jobs.set(jobId, [space.id, jobId, lastSeq]);
      const path =
        director && jobId === status.jobId
          ? "/director/chat"
          : `/spaces/${encodeURIComponent(space.id)}/jobs/${encodeURIComponent(jobId)}`;
      const browser = kind === "handoff";
      items.push({
        key: JSON.stringify(browser ? ["handoff", space.id, id] : [space.id, jobId, id]),
        kind: label,
        ...(automationId ? { automationId: JSON.stringify([space.id, automationId]) } : {}),
        context: space.name,
        route: browser
          ? `${path}?handoff=${encodeURIComponent(jobId)}`
          : `${path}?request=${encodeURIComponent(id)}`,
      });
    }
  }
  const stream = useStream();
  const watched = JSON.stringify([...jobs.values()]);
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
  // Commit a complete snapshot atomically. A failed later page keeps the last complete one.
  const tasks = useQuery({
    ...options,
    enabled: !!me,
    queryKey: ["voice-reviews", me?.id, "inbox"],
    queryFn: ({ signal }) =>
      authorized(async () => {
        const all: ToolOutput<"inbox.tasks.pending">["items"] = [];
        let cursor: string | null = null;
        do {
          const page: ToolOutput<"inbox.tasks.pending"> = await api.callTool(
            "inbox.tasks.pending",
            cursor ? { cursor } : {},
            { signal },
          );
          all.push(...page.items);
          cursor = page.next;
        } while (cursor);
        return all;
      }),
  });
  const accessible = reachable.filter((s) => !denied.has(s.id));
  const authorizations = useAuthorizations(accessible, me, visible);
  for (const authorization of authorizations) {
    if (
      !authorization.automationId ||
      !items.some((item) => item.automationId === authorization.automationId)
    )
      items.push(authorization);
  }
  const bySpace = new Map(accessible.map((space) => [space.id, space]));
  for (const task of tasks.data ?? []) {
    const space = task.spaceId ? bySpace.get(task.spaceId) : undefined;
    if (task.spaceId && !space) continue;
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
function useAuthorizations(spaces: Space[], me: Me | null | undefined, visible: Set<string> | null) {
  const api = useApi();
  const overview = useTool(
    "director.overview",
    { limit: 100 },
    { staleTime: 30000, refetchInterval: 60000, retry: false },
  );
  // Overview can omit a source on a partial refresh. Once discovered, consult its
  // authoritative list until access ends, even when the summary stops mentioning it.
  const [known, setKnown] = useState(new Set<string>());
  useEffect(() => {
    if (!overview.data) return;
    setKnown((old) => {
      const next = new Set(old);
      for (const space of overview.data.spaces)
        for (const kind of ["services", "automations"] as const)
          if (
            space.more.includes(kind) ||
            space.resources.some((r) => r.kind === kind && r.status === "needs_consent")
          )
            next.add(JSON.stringify([me?.id, space.id, kind]));
      return next.size === old.size ? old : next;
    });
  }, [overview.data, me?.id]);
  const needs = (kind: "services" | "automations") =>
    spaces.filter((space) => known.has(JSON.stringify([me?.id, space.id, kind])));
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
    if (
      !space ||
      !list.data ||
      deniedAccess(list.error) ||
      !canUse("services.consent", { me, space, visible })
    )
      continue;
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
      !list.data ||
      deniedAccess(list.error) ||
      !canUse("automations.consent", { me, space, visible }) ||
      person.data?.person.id !== me.id
    )
      continue;
    for (const a of list.data.items) {
      if (a.runAs !== person.data.person.shortId || a.consented !== false || a.status !== "needs_consent")
        continue;
      items.push({
        key: JSON.stringify(["automation", space.id, a.id, a.consentRevision]),
        automationId: JSON.stringify([space.id, a.id]),
        kind: "Automation access",
        context: space.name,
        route: `/spaces/${encodeURIComponent(space.id)}/automations?consent=${encodeURIComponent(a.id)}`,
      });
    }
  }
  return items;
}
