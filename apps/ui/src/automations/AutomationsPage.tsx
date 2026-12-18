import { ChevronRightIcon, ExclamationTriangleIcon } from "@heroicons/react/16/solid";
import { PencilIcon, PlayIcon, PowerIcon, TrashIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import type { automationTools } from "@turnpanel/api";
import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { Button } from "../design/button";
import { Highlight } from "../design/Highlight";
import { ConfirmDialog, EmptyState, Loaded, Outcome, Page, Switch } from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { RowMenu } from "../design/row-menu";
import { SearchField } from "../design/search-field";
import { Segmented } from "../design/segmented";
import { StatusDot } from "../design/status-dot";
import { Time } from "../design/time";
import { useReviewTarget } from "../jobs/useReviewTarget";
import { HostMarker, onHost } from "../spaces/HostMarker";
import { useSpace } from "../spaces/SpaceLayout";
import { useAutomationsLive } from "./live";
import { ServicesList } from "./ServicesList";
import { ACTION_WORD, runsAsWords, STATUS } from "./words";

export { runsAsWords };

type View = automationTools.AutomationView;

/** On first, then off, then ones with a problem; the newest-named last within a group is left to the file order. */
const RANK: Record<View["status"], number> = {
  active: 0,
  needs_consent: 1,
  paused: 2,
  disabled: 3,
  invalid: 4,
};

/** A job-continuing automation says so on its row, and warns when that job is gone or archived. */
function TargetFlag({ jobId, spaceId }: { jobId: string; spaceId: string }) {
  const job = useTool("jobs.get", { jobId, afterSeq: 0, limit: 1 }, { space: spaceId, retry: false });
  if (job.isPending) return null;
  const gone = job.isError;
  const archived = !gone && job.data.job.archivedAt !== null;
  if (!gone && !archived) return null;
  return (
    <span className="inline-flex items-center gap-1 text-micro text-error-ink">
      <ExclamationTriangleIcon aria-hidden="true" className="size-3.5" />
      {gone ? "Target job deleted" : "Target job archived"}
    </span>
  );
}

function AutomationRow({
  a,
  spaceId,
  myShortId,
  query,
}: {
  a: View;
  spaceId: string;
  myShortId: string | undefined;
  query: string;
}) {
  const space = useSpace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const can = useCan(space);
  const [confirm, setConfirm] = useState(false);
  const refresh = () => void client.invalidateQueries({ queryKey: toolKey("automations.list", spaceId) });
  const enable = useToolMutation("automations.enable", { space: spaceId, onSuccess: refresh });
  const run = useToolMutation("automations.run", { space: spaceId, onSuccess: refresh });
  const remove = useToolMutation("automations.delete", { space: spaceId, onSuccess: refresh });
  const consent = useToolMutation("automations.consent", { space: spaceId, onSuccess: refresh });
  const status =
    a.status === "active" && ["failed", "timed_out", "interrupted"].includes(a.lastRunStatus ?? "")
      ? { word: "Failing", dot: "failed" as const }
      : STATUS[a.status];
  const asksMe = myShortId !== undefined && a.runAs === myShortId && a.consented === false;
  const consentTarget = useReviewTarget<HTMLDivElement>("consent", asksMe ? a.id : undefined);
  const to = `/spaces/${spaceId}/automations/${a.id}`;
  const target = a.definition?.action.type === "job" ? a.definition.action.job_id : undefined;

  return (
    <RowMenu
      as="li"
      className="rounded-sm"
      label={`${a.name} actions`}
      menu={() => [
        {
          kind: "action",
          id: "open",
          label: "Open",
          icon: ChevronRightIcon,
          onSelect: () => navigate(to),
        },
        can("automations.update") &&
          a.definition !== null && {
            kind: "action",
            id: "edit",
            label: "Edit",
            icon: PencilIcon,
            onSelect: () => navigate(to),
          },
        can("automations.run") && {
          kind: "action",
          id: "run",
          label: "Run now",
          icon: PlayIcon,
          onSelect: () => run.mutate({ id: a.id }),
        },
        can("automations.enable") && {
          kind: "action",
          id: "enable",
          label: a.enabled ? "Turn off" : "Turn on",
          icon: PowerIcon,
          onSelect: () => enable.mutate({ id: a.id, enabled: !a.enabled }),
        },
        can("automations.delete") && { kind: "separator" },
        can("automations.delete") && {
          kind: "action",
          id: "delete",
          label: "Delete",
          icon: TrashIcon,
          tone: "danger",
          onSelect: () => setConfirm(true),
        },
      ]}
    >
      <div className="flex min-h-14 items-center gap-1 rounded-sm hover:bg-wash">
        <Link to={to} className="group flex min-h-14 min-w-0 flex-1 items-center gap-3 px-3 py-1.5 text-left">
          <StatusDot look={status.dot} />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate text-ui font-medium" title={a.name}>
                <Highlight text={a.name} query={query} />
              </span>
              {a.actionType ? (
                <span className="shrink-0 text-micro text-ink-subtle">{ACTION_WORD[a.actionType]}</span>
              ) : null}
              {target ? <TargetFlag jobId={target} spaceId={spaceId} /> : null}
            </span>
            <span className="block truncate text-micro text-ink-subtle" title={a.triggerSummary}>
              <Highlight text={a.triggerSummary} query={query} />
            </span>
          </span>
          {onHost(space) ? <HostMarker nodeName={space.homeNodeName} /> : null}
          <span className="flex shrink-0 flex-col items-end max-sm:hidden">
            <span className="text-ui text-ink">{status.word}</span>
            <span className="text-micro text-ink-subtle">
              {a.nextRunAt ? (
                <>
                  Next <Time iso={a.nextRunAt} />
                </>
              ) : a.lastRunAt ? (
                <>
                  Last <Time iso={a.lastRunAt} />
                </>
              ) : (
                "Not run yet"
              )}
            </span>
          </span>
          <ChevronRightIcon
            aria-hidden="true"
            className="size-4 shrink-0 text-ink-subtle transition-transform duration-[140ms] group-hover:translate-x-0.5"
          />
        </Link>
        {can("automations.enable") ? (
          <span className="pr-3">
            <Switch
              label={`${a.name} enabled`}
              checked={a.enabled}
              disabled={enable.isPending}
              onCheckedChange={(enabled) => enable.mutate({ id: a.id, enabled })}
            />
          </span>
        ) : null}
      </div>

      {asksMe ? (
        <div
          ref={consentTarget}
          tabIndex={-1}
          className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 pb-3 pl-9 text-ui"
        >
          <span className="min-w-0 flex-1 text-warning-ink">
            Waiting for you. It would use your sign-ins and personal secrets in this space.
          </span>
          <Button
            size="sm"
            variant="tonal"
            disabled={consent.isPending}
            onClick={() => consent.mutate({ id: a.id, grant: true })}
          >
            Allow to run as me
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={consent.isPending}
            onClick={() => consent.mutate({ id: a.id, grant: false })}
          >
            Not now
          </Button>
        </div>
      ) : null}
      {enable.error || run.error || remove.error || consent.error ? (
        <div className="px-3 pb-2 pl-9">
          <Outcome error={enable.error ?? run.error ?? remove.error ?? consent.error} />
        </div>
      ) : null}

      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Delete "${a.name}"?`}
        confirmLabel="Delete automation"
        danger
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => remove.mutate({ id: a.id }, { onSuccess: () => setConfirm(false) })}
      >
        <p>Its file is removed. Its run history stays in Activity.</p>
      </ConfirmDialog>
    </RowMenu>
  );
}

/** Does every word of the search appear in the automation's name, description, trigger or instruction? */
export function matches(a: View, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const action = a.definition?.action;
  const hay = [
    a.name,
    a.description ?? "",
    a.triggerSummary,
    action?.type === "job" ? action.instruction : (action?.program ?? ""),
  ]
    .join("\n")
    .toLowerCase();
  return words.every((w) => hay.includes(w));
}

/**
 * Automations (screens.md §2, automations.md): each one's trigger in plain words, next and last run, who it
 * runs as, an enable switch and the consent requests for automations that would run as you. A row opens the
 * automation's page; New automation opens the same editor empty.
 */
export function AutomationsPage() {
  const space = useSpace();
  const can = useCan(space);
  const [params, setParams] = useSearchParams();
  const view = params.get("view") === "services" ? "services" : "automations";
  const services = useTool("services.list", {}, { space: space.id });
  const me = useTool("people.me", {});
  const list = useTool("automations.list", {}, { space: space.id });
  useAutomationsLive(space.id);
  const myShortId = me.data?.person.shortId;
  const [query, setQuery] = useState("");
  const visit = useLocation().key;
  useEffect(() => {
    if (params.has("consent")) setQuery("");
  }, [visit, params]);
  const deferred = useDeferredValue(query.trim());
  const ordered = useMemo(
    () => [...(list.data?.items ?? [])].sort((x, y) => RANK[x.status] - RANK[y.status]),
    [list.data],
  );
  const shown = ordered.filter((a) => matches(a, deferred));
  const create =
    view === "automations" && can("automations.create") ? (
      <Link to={`/spaces/${space.id}/automations/new`} className={buttonLinkClass("primary")}>
        New automation
      </Link>
    ) : undefined;

  return (
    <Page
      title="Automations"
      description={
        view === "services"
          ? "Programs this space keeps running, like web servers and workers. They restart when they crash and start with the space."
          : "Work this space does on a schedule, on a webhook, or when something happens."
      }
      actions={
        <>
          <Link to={`/spaces/${space.id}/activity`} className={buttonLinkClass("neutral")}>
            Activity
          </Link>
          {create}
        </>
      }
    >
      <Segmented
        label="Automations or services"
        value={view}
        onChange={(v) => {
          const next = new URLSearchParams(params);
          if (v === "services") next.set("view", "services");
          else next.delete("view");
          setParams(next, { replace: true });
        }}
        segments={[
          { id: "automations", label: "Automations", count: list.data?.items.length },
          { id: "services", label: "Services", count: services.data?.items.length },
        ]}
      />
      {view === "services" ? (
        <>
          {(services.data?.items.length ?? 0) > 0 ? (
            <SearchField value={query} onChange={setQuery} label="Search services" />
          ) : null}
          <ServicesList query={deferred} />
        </>
      ) : null}
      {view === "automations" && ordered.length > 0 ? (
        <SearchField
          value={query}
          onChange={setQuery}
          label="Search automations"
          hint={deferred ? `${shown.length}/${ordered.length}` : undefined}
        />
      ) : null}
      {view === "automations" ? (
        <Loaded
          query={list}
          label="Loading automations"
          empty={
            <EmptyState title="No automations yet">
              Make one here, ask a harness to set one up, or add a file under /space/automations.
            </EmptyState>
          }
          isEmpty={(d) => d.items.length === 0}
        >
          {() =>
            shown.length === 0 ? (
              <p className="text-ui text-ink-muted">
                Nothing matches <span className="font-mono text-ink">{deferred}</span>.
              </p>
            ) : (
              <ul className="flex flex-col">
                {shown.map((a) => (
                  <AutomationRow key={a.id} a={a} spaceId={space.id} myShortId={myShortId} query={deferred} />
                ))}
              </ul>
            )
          }
        </Loaded>
      ) : null}
    </Page>
  );
}
