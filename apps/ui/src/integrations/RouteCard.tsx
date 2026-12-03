import { ChevronRightIcon } from "@heroicons/react/24/outline";
import { useId } from "react";
import { Button } from "../design/button";
import { ConnectForm } from "./ConnectForm";
import { type Connection, KIND_WORDS, type Route, type Target } from "./model";
import { DifficultyBadge } from "./parts";

const AUTH_WORDS = {
  oauth: "You sign in with the service.",
  key: "You paste an API key or token.",
  either: "You sign in, or paste an API key.",
} as const;

/**
 * One way to reach a service, as a row. The closed row carries what a choice is made on: its name, how hard
 * it is, and the one action. What it is, what you do and who holds the credentials sit behind the disclosure.
 */
export function RouteCard({
  spaceId,
  target,
  route,
  open,
  onToggle,
  connecting,
  onConnect,
  onCancel,
  onConnected,
  mayConnectSpace,
  mayConnectPerson,
  existing,
}: {
  spaceId: string;
  target: Target;
  route: Route;
  open: boolean;
  onToggle: () => void;
  connecting: boolean;
  onConnect: () => void;
  onCancel: () => void;
  onConnected: (c: Connection) => void;
  mayConnectSpace: boolean;
  mayConnectPerson: boolean;
  existing: number;
}) {
  const detailsId = useId();
  const expanded = open || connecting;
  const canConnect = mayConnectSpace || mayConnectPerson;
  return (
    <li data-route={route.id} className="rounded-sm">
      <div className="flex min-h-12 items-center gap-2 px-3 py-1.5">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-controls={detailsId}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-xs text-left focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--color-splash)]"
        >
          <ChevronRightIcon
            aria-hidden="true"
            className={`size-3.5 shrink-0 text-ink-muted transition-transform duration-100 ${expanded ? "rotate-90" : ""}`}
          />
          <span className="truncate text-ui font-medium text-ink">{route.label}</span>
          <DifficultyBadge difficulty={route.difficulty} />
        </button>
        {existing > 0 ? <span className="hidden text-micro text-ink-muted sm:inline">Connected</span> : null}
        {canConnect && !connecting ? (
          <Button size="sm" variant="neutral" onClick={onConnect}>
            {existing > 0 ? "Connect again" : "Connect"}
          </Button>
        ) : null}
      </div>
      <div id={detailsId} hidden={!expanded} className="flex flex-col gap-3 px-3 pb-3 pl-9">
        <p className="max-w-[72ch] text-ui text-ink">{route.summary}</p>
        <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
          <div className="flex flex-col gap-0.5">
            <dt className="text-micro font-medium text-ink-subtle">Kind</dt>
            <dd className="text-ui text-ink">{KIND_WORDS[route.kind]}</dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-micro font-medium text-ink-subtle">Sign-in</dt>
            <dd className="text-ui text-ink">{AUTH_WORDS[route.auth]}</dd>
          </div>
        </dl>
        {route.steps.length > 0 ? (
          <div className="flex flex-col gap-1">
            <p className="text-micro font-medium text-ink-subtle">What happens</p>
            <ol className="list-decimal pl-5 text-ui text-ink">
              {route.steps.map((s) => (
                <li key={`${s.type}:${s.text}`}>{s.text}</li>
              ))}
            </ol>
          </div>
        ) : null}
        {connecting ? (
          <div className="rounded-md bg-well p-4">
            <ConnectForm
              spaceId={spaceId}
              target={{ ...target, routes: [route] }}
              mayConnectSpace={mayConnectSpace}
              mayConnectPerson={mayConnectPerson}
              onCancel={onCancel}
              onConnected={onConnected}
            />
          </div>
        ) : null}
      </div>
    </li>
  );
}
