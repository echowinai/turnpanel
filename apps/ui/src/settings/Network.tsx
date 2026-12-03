import { useQueryClient } from "@tanstack/react-query";
import { type NetworkPolicy, runsOnHost } from "@turnpanel/api";
import { useState } from "react";
import { Link } from "react-router";
import { useCan } from "../api/capabilities";
import { useTool, useToolMutation } from "../api/hooks";
import { Button, field } from "../design/button";
import { Callout, ConfirmDialog, Group, Labeled, ListRow, Loaded, Outcome, RadioGroup } from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { Segmented } from "../design/segmented";
import { StatusDot } from "../design/status-dot";
import { Time } from "../design/time";
import { useSpace } from "../spaces/SpaceLayout";
import { useRuntimeLive } from "./useRuntimeLive";

type Mode = NetworkPolicy["mode"];

const MODES: { value: Mode; label: string; hint: string }[] = [
  { value: "open", label: "Open", hint: "Any address on the internet." },
  { value: "allow_list", label: "Allow-list", hint: "Only the hosts you list." },
  { value: "offline", label: "Offline", hint: "Nothing outside the space." },
];

const HOST = /^[A-Za-z0-9*]([A-Za-z0-9.*-]*[A-Za-z0-9])?$/;

/** Hosts the space may reach, as rows. Adding checks the name and says what is wrong next to the field. */
function AllowList({
  hosts,
  onChange,
  editable,
}: {
  hosts: string[];
  onChange: (hosts: string[]) => void;
  editable: boolean;
}) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Several hosts can be pasted at once, separated by spaces, commas or lines.
  const add = () => {
    const entered = draft
      .split(/[\s,]+/)
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
    if (entered.length === 0) return;
    const bad = entered.find((h) => !HOST.test(h));
    if (bad)
      return setError(`Use a host name such as api.example.org, without a scheme or path. Not ${bad}.`);
    const fresh = [...new Set(entered)].filter((h) => !hosts.includes(h));
    if (fresh.length === 0)
      return setError(
        entered.length === 1 ? `${entered[0]} is already on the list.` : "Those are already on the list.",
      );
    onChange([...hosts, ...fresh]);
    setDraft("");
    setError(null);
  };
  return (
    <Group
      title="Allowed hosts"
      note="Jobs may connect to these hosts and nothing else. A leading * covers subdomains."
    >
      {hosts.length === 0 ? (
        <p className="text-ui text-ink-muted">No hosts yet. The space reaches nothing until you add one.</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {hosts.map((h) => (
            <ListRow
              key={h}
              title={<span className="font-mono">{h}</span>}
              trailing={
                editable ? (
                  <Button size="sm" variant="ghost" onClick={() => onChange(hosts.filter((x) => x !== h))}>
                    Remove
                  </Button>
                ) : null
              }
            />
          ))}
        </ul>
      )}
      {editable ? (
        <form
          className="flex items-start gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
        >
          <div className="min-w-0 flex-1">
            <Labeled label="Add a host" error={error} hint="Paste several to add them together.">
              <input
                className={`${field} font-mono`}
                value={draft}
                placeholder="api.example.org"
                autoComplete="off"
                onChange={(e) => {
                  setDraft(e.target.value);
                  setError(null);
                }}
              />
            </Labeled>
          </div>
          <Button type="submit" variant="neutral" className="mt-7" disabled={!draft.trim()}>
            Add
          </Button>
        </form>
      ) : null}
    </Group>
  );
}

function RecentConnections({
  spaceId,
  allowed,
  onAllow,
}: {
  spaceId: string;
  /** Hosts already on the staged allow-list; null when the policy is not an allow-list. */
  allowed: string[] | null;
  onAllow?: (host: string) => void;
}) {
  const can = useCan(useSpace());
  const [only, setOnly] = useState<"all" | "blocked">("all");
  const mayRead = can("audit.query");
  const events = useTool(
    "audit.query",
    { space: spaceId, category: "network", action: "egress.connection", limit: 20 },
    { enabled: mayRead },
  );
  type Conn = {
    time: string;
    host: string;
    port: number;
    outcome: "allowed" | "blocked";
    reason?: string;
  };
  const rows: Conn[] = (events.data?.items ?? [])
    .flatMap((e) => (Array.isArray(e.details?.connections) ? (e.details.connections as Conn[]) : []))
    .sort((a, b) => b.time.localeCompare(a.time))
    .slice(0, 30);
  const shown = only === "blocked" ? rows.filter((r) => r.outcome === "blocked") : rows;
  return (
    <Group
      title="Recent connections"
      actions={
        mayRead ? (
          <span className="flex flex-wrap items-center gap-2">
            <Segmented
              label="Show connections"
              kind="filter"
              value={only}
              onChange={setOnly}
              segments={[
                { id: "all", label: "All" },
                { id: "blocked", label: "Blocked" },
              ]}
            />
            <Link className={buttonLinkClass("ghost", "sm")} to="/settings/audit">
              Open the audit log
            </Link>
          </span>
        ) : undefined
      }
    >
      {mayRead ? (
        <Loaded
          query={events}
          label="Loading connections"
          empty="The space has not connected to anything yet."
          isEmpty={() => rows.length === 0}
        >
          {() =>
            shown.length === 0 ? (
              <p className="text-ui text-ink-muted">Nothing was blocked lately.</p>
            ) : (
              <ul className="flex flex-col gap-1">
                {shown.map((c) => (
                  <ListRow
                    key={`${c.time}-${c.host}-${c.port}`}
                    leading={<StatusDot look={c.outcome === "allowed" ? "ok" : "failed"} small />}
                    title={
                      <span className="font-mono">
                        {c.host}:{c.port}
                      </span>
                    }
                    detail={
                      c.outcome === "allowed"
                        ? "Allowed"
                        : `Blocked${c.reason ? `: ${c.reason.replaceAll("_", " ")}` : ""}`
                    }
                    trailing={
                      <>
                        {c.outcome === "blocked" && allowed && onAllow && !allowed.includes(c.host) ? (
                          <Button size="sm" variant="ghost" onClick={() => onAllow(c.host)}>
                            Allow
                          </Button>
                        ) : null}
                        <Time iso={c.time} />
                      </>
                    }
                  />
                ))}
              </ul>
            )
          }
        </Loaded>
      ) : (
        <p className="text-ui text-ink-muted">Ask an organization admin or auditor to look.</p>
      )}
    </Group>
  );
}

/**
 * A space on the host has no VM, so nothing stands between its jobs and the network: there is no egress proxy and
 * no policy to set (vm-networking.md). The page says so instead of offering controls that would do nothing.
 */
export function NetworkSettings() {
  const space = useSpace();
  if (runsOnHost(space)) {
    return (
      <Group title="Policy" note="Who the space may talk to.">
        <Callout tone="warning" title="No network policy on the host">
          {space.name} runs directly on {space.homeNodeName}, so there is no egress proxy, no log of its
          connections and no network policy: its jobs reach whatever this computer reaches. Use a regular
          space when its network should be limited.
        </Callout>
      </Group>
    );
  }
  return <VmNetworkSettings />;
}

function VmNetworkSettings() {
  const space = useSpace();
  const client = useQueryClient();
  const can = useCan(space);
  const update = useToolMutation("spaces.update", {
    space: space.id,
    onSuccess: () => void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] }),
  });
  const policy = space.networkPolicy;
  const [mode, setMode] = useState<Mode>(policy.mode);
  const [hosts, setHosts] = useState<string[]>(policy.mode === "allow_list" ? policy.hosts : []);
  const [ports, setPorts] = useState(policy.mode === "offline" ? "" : policy.extraPorts.join(", "));
  const [confirm, setConfirm] = useState(false);
  const live = useRuntimeLive(space.id);
  const mayEdit = can("spaces.update");

  const portList = ports.split(/[\s,]+/).filter(Boolean);
  const portError = portList.every((p) => /^\d+$/.test(p) && Number(p) >= 1 && Number(p) <= 65535)
    ? null
    : "Use port numbers from 1 to 65535, separated by commas.";
  const savedMode = policy.mode;
  const savedHosts = policy.mode === "allow_list" ? policy.hosts : [];
  const savedPorts = policy.mode === "offline" ? [] : policy.extraPorts.map(String);
  const dirty =
    mode !== savedMode ||
    (mode === "allow_list" && hosts.join("\n") !== savedHosts.join("\n")) ||
    (mode !== "offline" && portList.join(",") !== savedPorts.join(","));
  const discard = () => {
    setMode(policy.mode);
    setHosts(savedHosts);
    setPorts(savedPorts.join(", "));
  };

  const next = (): NetworkPolicy => {
    const extraPorts = ports.split(/[\s,]+/).filter(Boolean);
    if (mode === "offline") return { mode };
    if (mode === "allow_list") return { mode, hosts, extraPorts };
    return { mode, extraPorts };
  };

  return (
    <>
      <Group
        title="Policy"
        note="Who the space may talk to."
        actions={
          mayEdit ? (
            <span className="flex items-center gap-2">
              {dirty ? (
                <Button variant="ghost" onClick={discard}>
                  Discard
                </Button>
              ) : null}
              <Button
                variant="primary"
                disabled={update.isPending || !dirty || Boolean(portError && mode !== "offline")}
                onClick={() => setConfirm(true)}
              >
                Save policy
              </Button>
            </span>
          ) : undefined
        }
      >
        <RadioGroup
          label="Network policy"
          value={mode}
          onValueChange={setMode}
          options={MODES}
          disabled={!mayEdit}
        />
        {mode !== "offline" ? (
          <Labeled
            label="Extra ports"
            error={portError}
            hint="Ports besides the web ones that jobs may use, separated by commas."
          >
            <input
              className={`${field} font-mono`}
              value={ports}
              readOnly={!mayEdit}
              onChange={(e) => setPorts(e.target.value)}
            />
          </Labeled>
        ) : null}
        <Outcome
          error={confirm ? null : update.error}
          done={dirty ? "Unsaved changes." : update.isSuccess ? "Saved." : undefined}
        />
      </Group>
      {mode === "allow_list" ? <AllowList hosts={hosts} onChange={setHosts} editable={mayEdit} /> : null}
      <Group title="Listening ports" note="Servers running inside the space, as last reported.">
        {live.ports && live.ports.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {live.ports.map((p) => (
              <ListRow
                key={p.port}
                title={<span className="font-mono">{p.port}</span>}
                detail={p.processName ?? "Unknown program"}
                trailing={
                  <a
                    className={buttonLinkClass("ghost", "sm")}
                    href={`/spaces/${space.id}/ports/${p.port}/`}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`Preview port ${p.port}`}
                  >
                    Preview
                  </a>
                }
              />
            ))}
          </ul>
        ) : (
          <p className="text-ui text-ink-muted">Nothing is listening, or no report has arrived yet.</p>
        )}
      </Group>
      <RecentConnections
        spaceId={space.id}
        allowed={mode === "allow_list" ? hosts : null}
        onAllow={mayEdit ? (host) => setHosts((h) => (h.includes(host) ? h : [...h, host])) : undefined}
      />
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Change the network policy?"
        confirmLabel="Change policy"
        pending={update.isPending}
        error={update.error}
        onConfirm={() => update.mutate({ networkPolicy: next() }, { onSuccess: () => setConfirm(false) })}
      >
        <p>
          New connections follow the policy at once. Connections already open may continue until they close.
        </p>
      </ConfirmDialog>
    </>
  );
}
