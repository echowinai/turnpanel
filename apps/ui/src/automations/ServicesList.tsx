import { ChevronRightIcon } from "@heroicons/react/16/solid";
import { ArrowPathIcon, PlayIcon, StopIcon, TrashIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import type { serviceTools } from "@turnpanel/api";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { Highlight } from "../design/Highlight";
import { ConfirmDialog, EmptyState, Loaded, Outcome } from "../design/kit";
import { RowMenu } from "../design/row-menu";
import { StatusDot } from "../design/status-dot";
import { useSpace } from "../spaces/SpaceLayout";
import { commandLine, serviceStatus, uptimeWords } from "./service-words";
import { useServicesLive } from "./services-live";

type View = serviceTools.ServiceView;

/** Does every word of the search appear in the service's name, description or command? */
export function serviceMatches(s: View, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = [s.name, s.description ?? "", commandLine(s.definition.command)].join("\n").toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** The line under a service's name: what it runs, and where it listens. */
function detail(s: View): string {
  const parts = [commandLine(s.definition.command)];
  if (s.port !== null) parts.push(`port ${s.port}`);
  return parts.join(" · ");
}

/** Its state's second line: how long it has been up and how often it was restarted, or why it isn't up. */
export function serviceSubline(s: View): string {
  const restarts = s.restartCount > 0 ? `, ${s.restartCount} restart${s.restartCount === 1 ? "" : "s"}` : "";
  if (s.status === "running" && s.uptimeSeconds !== null)
    return `Up ${uptimeWords(s.uptimeSeconds)}${restarts}`;
  if (s.status === "restarting") return `Try ${s.retriesInARow} of ${s.definition.restart.maxRetries}`;
  if (s.lastExitCode !== null || s.lastExitSignal !== null)
    return s.lastExitSignal ? `Ended by ${s.lastExitSignal}${restarts}` : `Exit ${s.lastExitCode}${restarts}`;
  return s.definition.startOnBoot ? "Starts with the space" : "Starts by hand";
}

function ServiceRow({ s, spaceId, query }: { s: View; spaceId: string; query: string }) {
  const space = useSpace();
  const can = useCan(space);
  const client = useQueryClient();
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState(false);
  const refresh = () => void client.invalidateQueries({ queryKey: toolKey("services.list", spaceId) });
  const start = useToolMutation("services.start", { space: spaceId, onSuccess: refresh });
  const stop = useToolMutation("services.stop", { space: spaceId, onSuccess: refresh });
  const restart = useToolMutation("services.restart", { space: spaceId, onSuccess: refresh });
  const remove = useToolMutation("services.delete", { space: spaceId, onSuccess: refresh });
  const status = serviceStatus(s);
  const to = `/spaces/${spaceId}/automations/services/${s.id}`;
  const up = ["running", "starting", "restarting", "waiting"].includes(s.status);
  const error = start.error ?? stop.error ?? restart.error ?? remove.error;

  return (
    <RowMenu
      as="li"
      className="rounded-sm"
      label={`${s.name} actions`}
      menu={() => [
        { kind: "action", id: "open", label: "Open", icon: ChevronRightIcon, onSelect: () => navigate(to) },
        can("services.start") &&
          !up && {
            kind: "action",
            id: "start",
            label: "Start",
            icon: PlayIcon,
            onSelect: () => start.mutate({ id: s.id }),
          },
        can("services.stop") &&
          up && {
            kind: "action",
            id: "stop",
            label: "Stop",
            icon: StopIcon,
            onSelect: () => stop.mutate({ id: s.id }),
          },
        can("services.restart") && {
          kind: "action",
          id: "restart",
          label: "Restart",
          icon: ArrowPathIcon,
          onSelect: () => restart.mutate({ id: s.id }),
        },
        can("services.delete") && { kind: "separator" },
        can("services.delete") && {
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
            <span className="block truncate text-ui font-medium" title={s.name}>
              <Highlight text={s.name} query={query} />
            </span>
            <span className="block truncate font-mono text-micro text-ink-subtle" title={detail(s)}>
              {detail(s)}
            </span>
          </span>
          <span className="flex shrink-0 flex-col items-end max-sm:hidden">
            <span className="text-ui text-ink">{status.word}</span>
            <span className="text-micro text-ink-subtle">{serviceSubline(s)}</span>
          </span>
          <ChevronRightIcon
            aria-hidden="true"
            className="size-4 shrink-0 text-ink-subtle transition-transform duration-[140ms] group-hover:translate-x-0.5"
          />
        </Link>
      </div>
      {error ? (
        <div className="px-3 pb-2 pl-9">
          <Outcome error={error} />
        </div>
      ) : null}
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Delete "${s.name}"?`}
        confirmLabel="Delete service"
        danger
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => remove.mutate({ id: s.id }, { onSuccess: () => setConfirm(false) })}
      >
        <p>Its processes are stopped, all of them, and its settings and logs are deleted.</p>
      </ConfirmDialog>
    </RowMenu>
  );
}

/** The space's services (services.md §8): each with its state, uptime, restarts and port; a row opens it. */
export function ServicesList({ query }: { query: string }) {
  const space = useSpace();
  const list = useTool("services.list", {}, { space: space.id, refetchInterval: 15_000 });
  useServicesLive(space.id);
  return (
    <Loaded
      query={list}
      label="Loading services"
      isEmpty={(d) => d.items.length === 0}
      empty={
        <EmptyState title="No services yet">
          A service is a program this space keeps running, like a web server or a worker. Ask a harness to run
          something as a service, and it shows up here.
        </EmptyState>
      }
    >
      {(d) => {
        const shown = d.items.filter((s) => serviceMatches(s, query));
        return shown.length === 0 ? (
          <p className="text-ui text-ink-muted">
            Nothing matches <span className="font-mono text-ink">{query}</span>.
          </p>
        ) : (
          <ul className="flex flex-col">
            {shown.map((s) => (
              <ServiceRow key={s.id} s={s} spaceId={space.id} query={query} />
            ))}
          </ul>
        );
      }}
    </Loaded>
  );
}
