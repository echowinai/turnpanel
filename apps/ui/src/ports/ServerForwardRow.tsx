import { ArrowTopRightOnSquareIcon, ClipboardDocumentIcon, WifiIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { portTools } from "@turnpanel/api";
import { useState } from "react";
import { useApi } from "../api/hooks";
import { Button, field, IconButton } from "../design/button";
import { copyText } from "../design/clipboard";
import { Chip, ListRow, Outcome } from "../design/kit";
import { type DotLook, StatusDot } from "../design/status-dot";
import { Tip } from "../design/tip";
import { openExternal } from "../shell/desktop";
import { LAN_LOOK, SharingNote, useLanConfirmation } from "./lan";

type ExecutionState = portTools.ForwardExecution["state"];

/** How the listener on the server looks on its row: its dot, and what it is doing in words. */
const EXECUTION_LOOK: Record<ExecutionState, { dot: DotLook; words: (host: string) => string }> = {
  pending: { dot: "running", words: (host) => `Waiting for ${host}` },
  binding: { dot: "running", words: (host) => `Starting on ${host}` },
  listening: { dot: "ok", words: (host) => `Listening on ${host}` },
  disconnected: { dot: "attention", words: () => "Disconnected from the space" },
  failed: { dot: "failed", words: (host) => `Couldn't listen on ${host}` },
};

const AUTH_NOTE = "TurnPanel doesn't sign anyone in to this port; rely on the service's own authentication.";

/** A TCP listener on the server, whose loopback is never mistaken for the browser's computer. */
export function ServerForwardRow({
  forward: f,
  host,
  lanSharing,
}: {
  forward: portTools.PortForwardOut;
  host: { name: string; addresses: string[] } | undefined;
  lanSharing: boolean;
}) {
  const api = useApi();
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const e = f.execution;
  const name = e?.host ?? host?.name ?? "the TurnPanel server";
  const confirmation = useLanConfirmation(name);
  const state: ExecutionState = e?.state ?? "binding";
  const ready = state === "listening" && Boolean(e?.url);
  const url = ready ? (e?.url as string) : null;
  const loopback = e?.bindAddress ? portTools.isLoopback(e.bindAddress) : true;
  const addresses = host?.addresses.filter((a) => !portTools.isLoopback(a)) ?? [];
  const lan = f.lan;
  const shared = lan.state === "shared";
  const look = LAN_LOOK[lan.state];

  const act = async (
    tool: "ports.forward" | "ports.stop" | "ports.confirm",
    input: Record<string, unknown>,
  ) => {
    setBusy(true);
    setError(null);
    try {
      await api.callTool(tool, { port: f.port, ...input }, { space: f.spaceId });
      await client.invalidateQueries({ queryKey: ["tool", "ports.list", f.spaceId] });
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setBusy(false);
    }
  };
  const share = (bindAddress: string | null) =>
    void act("ports.forward", { host: "server", allowLan: true, bindAddress });
  const unshare = () => void act("ports.forward", { host: "server", allowLan: false });
  const toggle = () => (shared ? unshare() : confirmation.ask(() => share(f.bindAddress)));

  const where = ready
    ? loopback
      ? `${EXECUTION_LOOK.listening.words(name)} · reachable from that server only`
      : `${EXECUTION_LOOK.listening.words(name)} · reachable on its network`
    : EXECUTION_LOOK[state].words(name);
  const job = f.lanRequest?.jobId;
  const asked = f.lanRequest?.bindAddress;
  const noAddress = addresses.length === 0;

  return (
    <>
      <ListRow
        stackTrailing
        leading={<StatusDot look={EXECUTION_LOOK[state].dot} />}
        title={
          <span className="inline-flex items-center gap-2">
            <span className="font-mono">
              {f.port} → {url ? url.replace(/^https?:\/\//, "") : name}
            </span>
            <Tip
              label={`Runs on ${name}, not on your computer. A loopback address there is that server's own. ${AUTH_NOTE}`}
              side="top"
            >
              {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the badge's explanation must be reachable by keyboard too. */}
              <span tabIndex={0} className="rounded-full">
                <Chip tone="info">Server</Chip>
              </span>
            </Tip>
            {look.chip ? <Chip tone={look.tone}>{look.chip}</Chip> : null}
            {f.keep ? <Chip>Kept</Chip> : null}
          </span>
        }
        detail={where}
        trailing={
          <>
            {lanSharing || shared ? (
              <Button
                size="sm"
                variant={shared ? "neutral" : "ghost"}
                aria-label={`Share port ${f.port} on ${name} network`}
                aria-pressed={shared}
                disabled={busy || (!shared && noAddress)}
                title={
                  !shared && noAddress ? `${name} has no private network address to share on.` : undefined
                }
                className={shared ? "text-warning-ink" : ""}
                onClick={toggle}
              >
                <WifiIcon className="size-4" aria-hidden="true" />
                <span className="max-sm:sr-only">{shared ? "Stop sharing" : "Share on network"}</span>
              </Button>
            ) : null}
            <a
              className="inline-flex h-8 items-center rounded-sm px-3 text-ui font-medium text-ink-muted hover:bg-wash hover:text-ink coarse:h-11"
              href={portTools.portPreviewPath(f.spaceId, f.port)}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Open a signed-in browser preview of port ${f.port} (HTTP only)`}
            >
              Preview
            </a>
            {url ? (
              <>
                <IconButton label={`Open ${url} in your browser`} onClick={() => openExternal(url)}>
                  <ArrowTopRightOnSquareIcon className="size-5" aria-hidden="true" />
                </IconButton>
                <IconButton label={`Copy ${url}`} onClick={() => void copyText(url, "Server address")}>
                  <ClipboardDocumentIcon className="size-5" aria-hidden="true" />
                </IconButton>
              </>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void act("ports.stop", { host: "server" })}
            >
              Stop
            </Button>
          </>
        }
      />
      {state === "failed" || state === "disconnected" ? (
        <li className="ml-11 list-none">
          <SharingNote failed label={`Forwarding port ${f.port} on ${name}`}>
            <span>
              {EXECUTION_LOOK[state].words(name)}
              {e?.error ? `: ${e.error}` : "."}
            </span>
            <span className="flex flex-wrap justify-end gap-2">
              <Button
                size="sm"
                variant="tonal"
                disabled={busy}
                onClick={() => void act("ports.forward", { host: "server" })}
              >
                Retry
              </Button>
            </span>
          </SharingNote>
        </li>
      ) : null}
      {lan.state === "requested" ? (
        <li className="ml-11 list-none">
          <SharingNote failed={false} label={`Sharing port ${f.port} on ${name} network`}>
            <span>
              {job ? "A job" : "An agent"} asked to share port {f.port} on the network of {name}
              {asked ? `, on ${asked} only` : ""}. It stays on that server until you answer.
            </span>
            <span className="flex flex-wrap justify-end gap-2">
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void act("ports.confirm", { host: "server", share: true, allow: false })}
              >
                Keep on server only
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={busy || !lanSharing}
                onClick={() =>
                  confirmation.ask(
                    () => void act("ports.confirm", { host: "server", share: true, allow: true }),
                  )
                }
              >
                Share on network
              </Button>
            </span>
          </SharingNote>
        </li>
      ) : ready && lan.state !== "local" && lan.state !== "shared" && lan.reason ? (
        <li className="ml-11 list-none">
          <SharingNote failed={lan.state === "failed"} label={`Sharing port ${f.port} on ${name} network`}>
            <span>{lan.reason}</span>
          </SharingNote>
        </li>
      ) : null}
      {shared ? (
        <li className="ml-11 flex list-none flex-col gap-1 rounded-sm bg-well px-3 py-2 text-micro text-ink-muted">
          {addresses.length > 1 ? (
            <label className="flex flex-wrap items-center gap-2">
              <span>Listen on</span>
              <select
                className={`${field} !h-8 w-auto max-w-full text-micro`}
                value={f.bindAddress ?? ""}
                disabled={busy}
                aria-label={`Network of ${name} port ${f.port} is shared on`}
                onChange={(event) => share(event.target.value || null)}
              >
                <option value="">First private address</option>
                {addresses.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <span>
            Other devices reach it only if they have a route to {name} and its firewall allows port{" "}
            {e?.port ?? f.port}. {AUTH_NOTE}
          </span>
        </li>
      ) : null}
      {error ? (
        <li className="ml-11 list-none">
          <Outcome error={error} />
        </li>
      ) : null}
      {confirmation.dialog}
    </>
  );
}
