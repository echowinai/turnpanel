import { ArrowLeftIcon, ChevronRightIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { Button, field } from "../design/button";
import { pluralise, relativeTime } from "../design/format";
import {
  Callout,
  Chip,
  ConfirmDialog,
  EmptyState,
  Group,
  Labeled,
  Loaded,
  Outcome,
  Switch,
} from "../design/kit";
import { StatusDot } from "../design/status-dot";
import { useSpace } from "../spaces/SpaceLayout";
import { useSignIn } from "./ConnectForm";
import { CopyDialog } from "./CopyDialog";
import { type Connection, KIND_WORDS, matchRange, STATE_WORDS, shortToolName, whereWords } from "./model";
import { DOT, Fact, Highlight, TargetMark } from "./parts";
import { RouteCard } from "./RouteCard";
import { paramsOf, RunPanel } from "./RunPanel";
import { SettingsForm } from "./SettingsForm";

/** The server's description ends with TurnPanel's own note about outside content; the page says that itself. */
const cleanDescription = (d: string) =>
  d.replace(/\s*\(from [^)]*\. Results are content from outside[^)]*\)\s*$/, "");

function ToolRow({
  spaceId,
  connection,
  tool,
  range,
}: {
  spaceId: string;
  connection: Connection;
  tool: { name: string; description: string; readOnly: boolean; inputSchema: Record<string, unknown> };
  range: [number, number] | null;
}) {
  const [open, setOpen] = useState(false);
  const params = paramsOf(tool.inputSchema);
  const short = shortToolName(tool.name);
  return (
    <li className="rounded-sm">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex min-h-12 w-full items-center gap-2 rounded-sm px-3 py-1.5 text-left hover:bg-wash focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--color-splash)]"
      >
        <ChevronRightIcon
          aria-hidden="true"
          className={`size-3.5 shrink-0 text-ink-muted transition-transform duration-100 ${open ? "rotate-90" : ""}`}
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-mono text-ui font-medium text-ink">
            <Highlight text={short} range={range} />
          </span>
          <span className="truncate text-micro text-ink-subtle">{cleanDescription(tool.description)}</span>
        </span>
        <Chip tone={tool.readOnly ? "neutral" : "warning"}>{tool.readOnly ? "Reads" : "Changes things"}</Chip>
      </button>
      {open ? (
        <div className="flex flex-col gap-4 px-3 pb-4 pl-9">
          <p className="max-w-[72ch] text-ui text-ink">{cleanDescription(tool.description)}</p>
          <p className="text-micro text-ink-subtle">
            Jobs call it as <span className="font-mono">{tool.name}</span>.
          </p>
          <div className="rounded-md bg-well p-4">
            <p className="mb-3 text-ui font-medium text-ink">Try it</p>
            <RunPanel
              spaceId={spaceId}
              connection={connection}
              tool={tool.name}
              params={params}
              readOnly={tool.readOnly}
            />
          </div>
        </div>
      ) : null}
    </li>
  );
}

/** The routes the catalogue lists for this connection's service, with the one in use marked. */
function Ways({ connection }: { connection: Connection }) {
  const space = useSpace();
  const can = useCan(space);
  const catalogue = useTool("integrations.catalogue", {}, { space: space.id });
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [connecting, setConnecting] = useState<string | null>(null);
  const target = catalogue.data?.targets.find((t) => t.id === connection.target);
  if (catalogue.isPending) return <p className="text-ui text-ink-muted">Loading</p>;
  if (!target) return <p className="text-ui text-ink-muted">No other ways are listed for this connection.</p>;
  return (
    <ul className="flex flex-col gap-1 rounded-md bg-well p-1 [&_.bg-well]:!bg-sheet">
      {target.routes.map((r) => (
        <RouteCard
          key={r.id}
          spaceId={space.id}
          target={target}
          route={r}
          open={open[r.id] === true}
          onToggle={() => setOpen((o) => ({ ...o, [r.id]: !o[r.id] }))}
          connecting={connecting === r.id}
          onConnect={() => setConnecting(r.id)}
          onCancel={() => setConnecting(null)}
          onConnected={() => setConnecting(null)}
          mayConnectSpace={can("integrations.connect", "space")}
          mayConnectPerson={can("integrations.connect", "person")}
          existing={r.id === connection.route ? 1 : 0}
        />
      ))}
    </ul>
  );
}

/** A key the server refused is replaced right where the page says so, without hunting for it in Settings. */
function NewKey({
  spaceId,
  connection,
  first = false,
}: {
  spaceId: string;
  connection: Connection;
  /** It has no key yet: the server asked for one (or a sign-in) the first time. */
  first?: boolean;
}) {
  const client = useQueryClient();
  const [key, setKey] = useState("");
  // Saving succeeds even when the service refuses the new key too, so the result's state says which it was.
  const [refusedAgain, setRefusedAgain] = useState(false);
  const update = useToolMutation("integrations.update", {
    space: spaceId,
    onSuccess: (info) => {
      setKey("");
      setRefusedAgain(info.state !== "connected");
      void client.invalidateQueries({ queryKey: toolKey("integrations.list", spaceId) });
    },
  });
  return (
    <form
      className="mt-3 flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!key.trim()) return;
        update.mutate({
          connectionId: connection.id,
          owner: connection.owner,
          settings: {},
          credential: key.trim(),
        });
      }}
    >
      <Labeled
        label={first ? "Key or token" : "New key"}
        hint={
          first
            ? "If it uses a key instead of a sign-in, paste it here. It is sent as Authorization: Bearer <key>, and it can't be shown again."
            : "Write-only: it can't be shown again."
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <input
            className={`${field} min-w-0 flex-1`}
            type="password"
            autoComplete="off"
            value={key}
            onChange={(e) => {
              setKey(e.target.value);
              setRefusedAgain(false);
            }}
          />
          <Button type="submit" variant="primary" disabled={!key.trim() || update.isPending}>
            Use this key
          </Button>
        </div>
      </Labeled>
      {update.error ? (
        <Outcome error={update.error} />
      ) : refusedAgain ? (
        <Outcome error={new Error("That key was refused too. Check it and try another.")} />
      ) : null}
    </form>
  );
}

/** One connection: its state, where it points, what it can do, and a way to try each tool. */
export function ConnectionPage({ connection, onBack }: { connection: Connection; onBack: () => void }) {
  const space = useSpace();
  const client = useQueryClient();
  const can = useCan(space);
  const signIn = useSignIn(space.id);
  const [removing, setRemoving] = useState(false);
  const [copying, setCopying] = useState(false);
  const [search, setSearch] = useState("");
  const connected = connection.state === "connected";
  const tools = useTool(
    "integrations.tools",
    { connectionId: connection.id, owner: connection.owner },
    { space: space.id, enabled: connected },
  );
  const disconnect = useToolMutation("integrations.disconnect", {
    space: space.id,
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: toolKey("integrations.list", space.id) });
      onBack();
    },
  });
  const mayChange = can("integrations.disconnect", connection.owner);
  const linked = Boolean(connection.settings.spaceId);
  const toggle = useToolMutation("integrations.update", {
    space: space.id,
    onSuccess: () => void client.invalidateQueries({ queryKey: toolKey("integrations.list", space.id) }),
  });
  const mayRun = can("integrations.run");
  const query = search.trim().toLowerCase();
  const word = STATE_WORDS[connection.state];
  // The same query Ways below reads, so it costs no second request.
  const catalogue = useTool("integrations.catalogue", {}, { space: space.id });
  const route = catalogue.data?.targets
    .find((t) => t.id === connection.target)
    ?.routes.find((r) => r.id === connection.route);
  // A refused key on a key-only route can't be fixed by OAuth, so only the new key is offered there. Until the
  // catalogue says which kind of route it is, Sign in waits rather than appear and vanish.
  const offerSignIn =
    connection.state === "needs_authorization" &&
    mayChange &&
    !(connection.keyRefused && (catalogue.isPending || route?.auth === "key"));
  // A server asked for a sign-in or a key before any key was given (a job connected it without one): it may not
  // do OAuth at all, so its key can be given here too, not only in its settings.
  const offerFirstKey =
    connection.state === "needs_authorization" &&
    !connection.keyRefused &&
    mayChange &&
    connection.kind === "remote_mcp" &&
    !linked &&
    route !== undefined &&
    route.auth !== "oauth";
  const problem =
    connection.lastError ??
    (connection.keyRefused
      ? "The service refused the stored key."
      : offerFirstKey
        ? "It asks for a sign-in or a key."
        : null);

  return (
    <div className="flex flex-col gap-8">
      <button
        type="button"
        onClick={onBack}
        className="inline-flex w-fit items-center gap-1.5 text-micro text-ink-muted hover:text-ink"
      >
        <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
        Integrations
      </button>
      <header className="flex flex-wrap items-center gap-4">
        <TargetMark label={connection.target} size="lg" />
        <div className="flex min-w-[12rem] flex-1 flex-col gap-1">
          <h2 className="truncate font-display text-h3 font-semibold">{connection.name}</h2>
          <div className="flex items-center gap-2 text-ui text-ink-muted">
            <StatusDot look={DOT[connection.state]} small />
            <span>{word}</span>
            <span aria-hidden="true">/</span>
            <span>{connection.owner === "space" ? "For the whole space" : "Only yours"}</span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {offerSignIn ? (
            <Button variant="primary" disabled={signIn.pending} onClick={() => signIn.start(connection)}>
              Sign in
            </Button>
          ) : null}
          {mayChange ? (
            <span className="flex items-center gap-2 text-ui text-ink-muted">
              On
              <Switch
                label="On"
                checked={connection.state !== "disabled"}
                disabled={toggle.isPending}
                onCheckedChange={(enabled) =>
                  toggle.mutate({
                    connectionId: connection.id,
                    owner: connection.owner,
                    settings: {},
                    enabled,
                  })
                }
              />
            </span>
          ) : null}
          {mayChange && connection.owner === "space" && !linked ? (
            <Button variant="neutral" onClick={() => setCopying(true)}>
              Copy to other spaces
            </Button>
          ) : null}
          {mayChange ? (
            <Button variant="ghost" onClick={() => setRemoving(true)}>
              Disconnect
            </Button>
          ) : null}
        </div>
      </header>
      {toggle.error ? (
        <Callout tone="danger" role="alert">
          {toggle.error.message}
        </Callout>
      ) : null}
      {signIn.error ? (
        <Callout tone="danger" role="alert">
          {signIn.error.message}
        </Callout>
      ) : null}
      {problem ? (
        <Callout tone={connection.state === "failing" ? "danger" : "warning"} title={word}>
          {problem}
          {connection.keyRefused && mayChange ? <NewKey spaceId={space.id} connection={connection} /> : null}
          {offerFirstKey ? <NewKey spaceId={space.id} connection={connection} first /> : null}
        </Callout>
      ) : null}
      <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-3">
        <Fact label="Kind">{KIND_WORDS[connection.kind]}</Fact>
        <Fact label="Points to">
          <span className="break-all font-mono text-micro">{whereWords(connection)}</span>
        </Fact>
        <Fact label="Last used">
          {connection.lastUsedAt ? relativeTime(connection.lastUsedAt) : "Not yet"}
        </Fact>
      </dl>
      <Group
        title="What it can do"
        note={
          connected
            ? "Jobs in this space get these tools. Try one here to see what it returns."
            : "Tools appear here once it is connected."
        }
      >
        {!connected ? (
          <EmptyState
            title={
              connection.state === "needs_authorization" ? "Sign in to see its tools" : "No tools right now"
            }
          />
        ) : (
          <Loaded
            query={tools}
            label="Loading tools"
            empty={<EmptyState title="It offers no tools" />}
            isEmpty={(d) => d.items.length === 0}
          >
            {(d) => {
              const rows = d.items.filter(
                (t) => !query || `${shortToolName(t.name)} ${t.description}`.toLowerCase().includes(query),
              );
              return (
                <div className="flex flex-col gap-2">
                  {d.items.length > 6 ? (
                    <input
                      type="search"
                      aria-label="Search tools"
                      placeholder={`Search ${pluralise(d.items.length, "tool")}`}
                      className={field}
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                  ) : null}
                  {rows.length === 0 ? (
                    <p className="text-ui text-ink-muted">No tool matches "{search.trim()}".</p>
                  ) : (
                    <ul className="flex flex-col gap-1 rounded-md bg-well p-1 [&_.bg-well]:!bg-sheet">
                      {rows.map((t) =>
                        mayRun ? (
                          <ToolRow
                            key={t.name}
                            spaceId={space.id}
                            connection={connection}
                            tool={t}
                            range={matchRange(search, shortToolName(t.name))}
                          />
                        ) : (
                          <li key={t.name} className="flex min-h-12 flex-col justify-center px-3 py-1.5">
                            <span className="font-mono text-ui font-medium text-ink">
                              {shortToolName(t.name)}
                            </span>
                            <span className="truncate text-micro text-ink-subtle">
                              {cleanDescription(t.description)}
                            </span>
                          </li>
                        ),
                      )}
                    </ul>
                  )}
                </div>
              );
            }}
          </Loaded>
        )}
      </Group>
      {connection.log?.length ? (
        <Group
          title="What the server logged"
          note="Its latest messages (MCP logging), newest last. They stay here and never reach a model."
        >
          <ol className="flex max-h-72 flex-col gap-1 overflow-auto rounded-md bg-well p-3 font-mono text-micro">
            {connection.log.map((l, i) => (
              <li key={i} className="flex gap-2 [overflow-wrap:anywhere]">
                <span className="shrink-0 text-ink-subtle">{relativeTime(l.at)}</span>
                <span
                  className={`shrink-0 ${["error", "critical", "alert", "emergency"].includes(l.level) ? "text-error-ink" : l.level === "warning" ? "text-warning-ink" : "text-ink-muted"}`}
                >
                  {l.level}
                </span>
                <span className="text-ink">
                  {l.logger ? `${l.logger}: ` : ""}
                  {l.text}
                </span>
              </li>
            ))}
          </ol>
        </Group>
      ) : null}
      {mayChange && !linked ? (
        <Group title="Settings" note="Change its name, where it points, how it signs in and what it sends.">
          <SettingsForm spaceId={space.id} connection={connection} />
        </Group>
      ) : null}
      <Group title="Ways to connect" note={`The ways TurnPanel can reach ${connection.target}.`}>
        <Ways connection={connection} />
      </Group>
      <CopyDialog
        open={copying}
        onOpenChange={setCopying}
        space={space}
        connections={[connection]}
        initial={[connection.id]}
      />
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={`Disconnect ${connection.name}?`}
        confirmLabel="Disconnect"
        danger
        pending={disconnect.isPending}
        error={disconnect.error}
        onConfirm={() => disconnect.mutate({ connectionId: connection.id, owner: connection.owner })}
      >
        <p>Its stored credentials are deleted and its tools disappear at once.</p>
      </ConfirmDialog>
    </div>
  );
}
