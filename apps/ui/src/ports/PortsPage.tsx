import { ArrowTopRightOnSquareIcon, ClipboardDocumentIcon, WifiIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError, portTools } from "@turnpanel/api";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useCan } from "../api/capabilities";
import { useApi, useToolMutation } from "../api/hooks";
import { Button, field, IconButton } from "../design/button";
import { copyText } from "../design/clipboard";
import { formatBytes, pluralise } from "../design/format";
import {
  Callout,
  Check,
  Chip,
  EmptyState,
  ErrorBlock,
  FormDialog,
  Group,
  Labeled,
  ListRow,
  Outcome,
  Page,
  RowsSkeleton,
  Sections,
  SettingRow,
  SettingsList,
  Switch,
} from "../design/kit";
import { StatusDot } from "../design/status-dot";
import { Tip } from "../design/tip";
import { toast } from "../design/toast";
import { useRuntimeLive } from "../settings/useRuntimeLive";
import { openExternal } from "../shell/desktop";
import { useSpace } from "../spaces/SpaceLayout";
import { allowHere, answerShareHere, forwardHere, shareHere } from "./actions";
import { deviceId, type LocalForward, lanOf } from "./desktop-forwards";
import {
  LAN_LOOK,
  LAN_WARNING,
  LanAddresses,
  lanConfirmed,
  SharingNote,
  useLanAddresses,
  useLanConfirmation,
} from "./lan";
import { ServerForwardRow } from "./ServerForwardRow";
import { useForwardingContext, useLocalForwards, usePortsList } from "./usePorts";

type PortForward = portTools.PortForward;
type PortForwardOut = portTools.PortForwardOut;
type ListeningPort = portTools.ListeningPort;

const message = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));

/** True for a moment after bytes moved: the row's traffic light. */
function useBusy(lastActive: number): boolean {
  const [, redraw] = useState(0);
  const busy = Date.now() - lastActive < 1500;
  useEffect(() => {
    if (!busy) return;
    const t = setTimeout(() => redraw((n) => n + 1), 1500);
    return () => clearTimeout(t);
  }, [busy]);
  return busy;
}

/**
 * The space's Ports (screens.md section 2, vm-networking.md section 5a): what listens in the space, and what the
 * person forwards to their own computer. In the desktop app a forward is `localhost:<port>` on this computer for any
 * TCP service; in a browser a web server opens as a private preview, and anything else needs the app or the CLI.
 */
export function PortsPage() {
  const space = useSpace();
  const can = useCan(space);
  const list = usePortsList(space.id);
  const live = useRuntimeLive(space.id, space.kind === "regular");
  const local = useLocalForwards();
  const ctx = useForwardingContext();
  const [dialog, setDialog] = useState<{ port?: number } | null>(null);
  // `ports.open` with a port (a job's button, a toast's Review): that forward's controls in view.
  const [params] = useSearchParams();
  const focusPort = Number(params.get("port")) || null;
  const mayForward = can("ports.forward");
  const waiting = space.kind === "regular" && live.status !== undefined && live.status !== "running";

  const data = list.data;
  const pending = data?.forwards.filter((f) => f.status === "pending") ?? [];
  const active = data?.forwards.filter((f) => f.status === "active") ?? [];
  const forwardedHere = new Set(local.filter((f) => f.spaceId === space.id).map((f) => f.port));

  return (
    <Page
      title="Ports"
      description="Servers running in this space, and TCP forwards on your selected host."
      actions={
        mayForward ? (
          <Button variant="primary" onClick={() => setDialog({})}>
            Forward a port
          </Button>
        ) : undefined
      }
    >
      {!ctx ? (
        <Callout title="Forward TCP ports on the TurnPanel server">
          Server forwards listen on {data?.serverHost?.name ?? "the TurnPanel server"}, not automatically on
          your computer. Localhost is on that server. An authenticated browser preview is a separate HTTP
          option. To listen on your own computer, use the desktop app or{" "}
          <code className="font-mono">turnpanel forward "{space.name}" &lt;port&gt;</code>.
        </Callout>
      ) : null}
      {data && !data.lanSharing ? (
        <Callout title="Sharing on the local network is off">
          {portTools.LAN_OFF_REASON} An administrator can turn it on again in Settings, Organization.
        </Callout>
      ) : null}
      {data?.onHost ? (
        <Callout>
          This space runs directly on its computer, so its servers already listen there. Forward a port to
          reach one from another computer.
        </Callout>
      ) : null}
      {list.isPending ? (
        <RowsSkeleton label="Loading ports" />
      ) : list.error ? (
        <ErrorBlock error={list.error} onRetry={() => void list.refetch()} />
      ) : data ? (
        <Sections>
          {pending.length > 0 ? (
            <Group title="Asked by agents" note="An agent wants to forward these ports on the selected host.">
              <ul className="flex flex-col gap-1">
                {pending.map((f) => (
                  <PendingRow key={`${f.port}:${f.createdAt}`} spaceId={space.id} forward={f} />
                ))}
              </ul>
            </Group>
          ) : null}
          <Group title="Forwarded ports">
            {active.length === 0 ? (
              <EmptyState title="Nothing is forwarded">
                {ctx
                  ? "Forward a port to reach a server in the space at localhost on this computer."
                  : "Forwards you make in the desktop app or with turnpanel forward show here."}
              </EmptyState>
            ) : (
              <ul className="flex flex-col gap-1">
                {active.map((f) =>
                  f.host === "server" ? (
                    <ServerForwardRow
                      key={`server:${f.port}`}
                      forward={f}
                      host={data.serverHost}
                      lanSharing={data.lanSharing}
                    />
                  ) : (
                    <ForwardRow
                      key={`${f.port}:${f.device ?? "none"}`}
                      spaceId={space.id}
                      forward={f}
                      local={
                        f.device === deviceId() || f.device === null
                          ? local.find((l) => l.spaceId === space.id && l.port === f.port)
                          : undefined
                      }
                      inApp={Boolean(ctx)}
                      waiting={waiting}
                      lanSharing={data.lanSharing}
                      focused={focusPort === f.port}
                    />
                  ),
                )}
              </ul>
            )}
          </Group>
          {data.onHost ? null : (
            <Group
              title="Listening in this space"
              note={waiting ? "Waiting for the space: it isn't running, so nothing listens." : undefined}
            >
              {data.listening.length === 0 ? (
                <EmptyState title="No servers yet">
                  When a job starts a server, its port shows here, with the program and the job that started
                  it.
                </EmptyState>
              ) : (
                <ul className="flex flex-col gap-1">
                  {data.listening.map((p) => (
                    <ListeningRow
                      key={p.port}
                      spaceId={space.id}
                      listening={p}
                      forwarded={forwardedHere.has(p.port) || active.some((f) => f.port === p.port)}
                      onForward={mayForward ? () => setDialog({ port: p.port }) : undefined}
                    />
                  ))}
                </ul>
              )}
            </Group>
          )}
          {mayForward ? (
            <PortSettings
              spaceId={space.id}
              settings={data.settings}
              inApp={Boolean(ctx)}
              lanSharing={data.lanSharing}
            />
          ) : null}
        </Sections>
      ) : null}
      <ForwardDialog
        key={dialog?.port ?? "new"}
        spaceId={space.id}
        open={dialog !== null}
        initialPort={dialog?.port}
        serverHost={data?.serverHost}
        lanSharing={data?.lanSharing ?? false}
        lanByDefault={data?.settings.lanByDefault ?? false}
        onOpenChange={(open) => !open && setDialog(null)}
      />
    </Page>
  );
}

function PendingRow({ spaceId, forward }: { spaceId: string; forward: PortForward }) {
  const ctx = useForwardingContext();
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const answer = async (allow: boolean) => {
    setBusy(true);
    try {
      if (allow && ctx && forward.host !== "server") await allowHere(ctx, spaceId, forward.port);
      else
        await api.callTool(
          "ports.confirm",
          { port: forward.port, allow, ...(ctx ? {} : { host: "server" }) },
          { space: spaceId },
        );
    } catch (e) {
      toast({ title: `Couldn't answer for port ${forward.port}`, body: message(e), tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  const job = forward.requestedBy.jobId;
  // Sharing is a second answer, on the forward once it runs: allowing this keeps it on the computer.
  const also = forward.lanRequest
    ? " It also asks to share it on the forwarding host network; you answer that on the forward once it runs."
    : "";
  return (
    <ListRow
      stackTrailing
      leading={<StatusDot look="attention" />}
      title={<span className="font-mono">Port {forward.port}</span>}
      detail={
        job ? (
          <>
            Asked by <Link to={`/spaces/${spaceId}/jobs/${job}`}>a job</Link>. Allowing it lets agents here
            forward ports without asking.{also}
          </>
        ) : (
          `Allowing it lets agents here forward ports without asking.${also}`
        )
      }
      trailing={
        <>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void answer(false)}>
            Decline
          </Button>
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void answer(true)}>
            Allow
          </Button>
        </>
      }
    />
  );
}

/** Which device runs a forward, in words. */
function deviceWords(forward: PortForward, local: LocalForward | undefined): string {
  if (forward.device === null) return "No device has taken it yet";
  if (forward.device.startsWith("cli-")) return "The turnpanel command";
  if (forward.device === deviceId()) return local?.elsewhere ? "Another window of this app" : "This computer";
  return "Another of your devices";
}

function ForwardRow({
  spaceId,
  forward,
  local,
  inApp,
  waiting,
  lanSharing,
  focused,
}: {
  spaceId: string;
  forward: PortForwardOut;
  local: LocalForward | undefined;
  inApp: boolean;
  waiting: boolean;
  lanSharing: boolean;
  /** Opened for this forward (`ports.open` with its port): scroll to it and put its sharing control in reach. */
  focused: boolean;
}) {
  const ctx = useForwardingContext();
  const api = useApi();
  const client = useQueryClient();
  // Read the forwards again at once rather than waiting for the change event, so the row never shows a stale state.
  const reread = () => client.invalidateQueries({ queryKey: ["tool", "ports.list", spaceId] });
  const [stopping, setStopping] = useState(false);
  const [sharing, setSharing] = useState<boolean | null>(null);
  const [answering, setAnswering] = useState(false);
  const confirmation = useLanConfirmation();
  const busy = useBusy(local?.lastActive ?? 0);
  const note = useRef<HTMLDivElement>(null);
  const mine = forward.device === deviceId();
  const port = local?.localPort ?? forward.boundPort ?? forward.localPort ?? forward.port;
  const address = `localhost:${port}`;
  const where = forward.device?.startsWith("cli-")
    ? "From the turnpanel command"
    : mine || forward.device === null
      ? local?.elsewhere
        ? "In another window of this app"
        : null
      : "On another of your devices";
  const status: { look: "ok" | "running" | "attention" | "off"; words: string } = waiting
    ? { look: "attention", words: "Waiting for space" }
    : local?.problem
      ? { look: "attention", words: local.problem }
      : local && !local.elsewhere
        ? {
            look: busy ? "running" : "ok",
            words: `Forwarding · ${pluralise(local.connections, "connection")} · ${formatBytes(local.bytesIn + local.bytesOut)}`,
          }
        : { look: "off", words: where ?? (inApp ? "Starting" : "On your desktop app") };

  useEffect(() => {
    if (!focused) return;
    note.current?.scrollIntoView?.({ block: "center" });
    note.current?.focus();
  }, [focused]);

  const stop = async () => {
    setStopping(true);
    try {
      // A forward no device took yet stops everywhere; any other on its own device.
      await api.callTool(
        "ports.stop",
        { port: forward.port, ...(forward.device ? { device: forward.device } : {}) },
        { space: spaceId },
      );
      if (ctx && local && !local.elsewhere) await ctx.fw.close(spaceId, forward.port);
    } catch (e) {
      toast({ title: `Couldn't stop forwarding port ${forward.port}`, body: message(e), tone: "error" });
    } finally {
      setStopping(false);
    }
  };

  // Sharing is changed where the forward runs: here, in this window. The browser can't listen at all. Running
  // here, where this window listens is the truth; elsewhere, what the device last reported.
  const runsHere = Boolean(ctx && local && !local.elsewhere);
  const lan =
    runsHere && local
      ? portTools.lanStatus({ ...forward, listenAddress: local.host }, lanSharing)
      : forward.lan;
  const shared = runsHere && local ? lanOf(local.host).allowLan : lan.state === "shared";
  const state: portTools.LanState =
    sharing === true ? "enabling" : sharing === false ? "disabling" : lan.state;
  const look = LAN_LOOK[state];

  const share = async (on: boolean, bindAddress: string | null = null) => {
    if (!ctx) return;
    setSharing(on);
    try {
      await shareHere(ctx, spaceId, forward.port, { allowLan: on, bindAddress });
      await reread();
      toast(
        on
          ? { title: `Port ${forward.port} is shared on your local network`, tone: "success" }
          : { title: `Port ${forward.port} is on this computer only again`, tone: "success" },
      );
    } catch (e) {
      toast({
        title: on
          ? `Couldn't share port ${forward.port} on your network`
          : `Couldn't take port ${forward.port} back to this computer`,
        body: message(e),
        tone: "error",
      });
      await reread();
    } finally {
      setSharing(null);
    }
  };
  const toggle = () => (shared ? void share(false) : confirmation.ask(() => void share(true)));
  const answer = async (allow: boolean) => {
    setAnswering(true);
    try {
      await answerShareHere(ctx ?? { api }, spaceId, forward, allow);
      await reread();
      if (!allow) toast({ title: `Port ${forward.port} stays on your computer only`, tone: "success" });
    } catch (e) {
      toast({ title: `Couldn't answer for port ${forward.port}`, body: message(e), tone: "error" });
    } finally {
      setAnswering(false);
    }
  };

  const job = forward.lanRequest?.jobId;
  const asked = forward.lanRequest?.bindAddress;
  // Why sharing can't be changed here, when it can't, and what to do instead.
  const elsewhere = !ctx
    ? "Sharing on your network is changed in the TurnPanel desktop app that runs this forward."
    : forward.device?.startsWith("cli-")
      ? "Run turnpanel forward with --allow-lan to share it from the terminal."
      : local?.elsewhere
        ? "Change sharing in the window of this app that runs it."
        : !mine && forward.device !== null
          ? "Change sharing on the device that runs it."
          : null;

  return (
    <>
      <ListRow
        stackTrailing
        leading={<StatusDot look={status.look} />}
        title={
          <span className="inline-flex items-center gap-2">
            <span className="font-mono">
              {forward.port} → {address}
            </span>
            {look.chip ? (
              <Tip
                label={lan.reason ?? "Shared on your local network: other devices there can reach it."}
                side="top"
              >
                {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the badge's explanation must be reachable by keyboard too. */}
                <span tabIndex={0} className="rounded-full">
                  <Chip tone={look.tone}>{look.chip}</Chip>
                </span>
              </Tip>
            ) : null}
            {forward.keep ? <Chip>Kept</Chip> : null}
          </span>
        }
        detail={status.words}
        trailing={
          <>
            {runsHere && (lanSharing || shared) ? (
              <Button
                size="sm"
                variant={shared ? "neutral" : "ghost"}
                aria-label={`Share port ${forward.port} on local network`}
                aria-pressed={shared}
                disabled={sharing !== null}
                className={shared ? "text-warning-ink" : ""}
                onClick={toggle}
              >
                <WifiIcon className="size-4" aria-hidden="true" />
                <span className="max-sm:sr-only">
                  {sharing === true
                    ? "Sharing…"
                    : sharing === false
                      ? "Stopping…"
                      : shared
                        ? "Stop sharing"
                        : "Share on network"}
                </span>
              </Button>
            ) : null}
            {local && !local.elsewhere ? (
              <IconButton
                label={`Open ${address} in your browser`}
                onClick={() => openExternal(`http://${address}`)}
              >
                <ArrowTopRightOnSquareIcon className="size-5" aria-hidden="true" />
              </IconButton>
            ) : null}
            <IconButton label={`Copy ${address}`} onClick={() => void copyText(address, "Address")}>
              <ClipboardDocumentIcon className="size-5" aria-hidden="true" />
            </IconButton>
            <Button size="sm" variant="ghost" disabled={stopping} onClick={() => void stop()}>
              Stop
            </Button>
          </>
        }
      />
      {state !== "local" && state !== "shared" ? (
        <li className="ml-11 list-none">
          <SharingNote
            ref={note}
            failed={state === "failed"}
            label={`Sharing port ${forward.port} on your local network`}
            focused={focused}
          >
            {state === "requested" ? (
              <>
                <span>
                  {job ? (
                    <>
                      <Link className="underline" to={`/spaces/${spaceId}/jobs/${job}`}>
                        A job
                      </Link>{" "}
                      asked
                    </>
                  ) : (
                    "An agent asked"
                  )}{" "}
                  to share port {forward.port} on your local network
                  {asked ? `, on ${asked} only` : ""}. It stays on this computer until you answer.{" "}
                  {LAN_WARNING}
                </span>
                <span className="flex flex-wrap justify-end gap-2">
                  <Button size="sm" variant="ghost" disabled={answering} onClick={() => void answer(false)}>
                    Keep on this computer
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={answering || !lanSharing}
                    onClick={() => confirmation.ask(() => void answer(true))}
                  >
                    Share on network
                  </Button>
                </span>
              </>
            ) : state === "failed" ? (
              <>
                <span>
                  Couldn't share port {forward.port} on your network: {lan.reason} It still works on this
                  computer.
                </span>
                {runsHere ? (
                  <span className="flex flex-wrap justify-end gap-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={sharing !== null}
                      onClick={() => void share(false)}
                    >
                      Keep on this computer
                    </Button>
                    <Button
                      size="sm"
                      variant="tonal"
                      disabled={sharing !== null}
                      onClick={() => void share(true, forward.bindAddress)}
                    >
                      Try again
                    </Button>
                  </span>
                ) : elsewhere ? (
                  <span>{elsewhere}</span>
                ) : null}
              </>
            ) : state === "enabling" || state === "disabling" ? (
              <span>
                {sharing !== null
                  ? state === "enabling"
                    ? "Moving the listener onto your network…"
                    : "Taking the listener back to this computer…"
                  : `${lan.reason ?? ""} Runs on: ${deviceWords(forward, local)}.`}
              </span>
            ) : state === "unavailable" ? (
              <span>{lan.reason}</span>
            ) : null}
          </SharingNote>
        </li>
      ) : null}
      {shared && runsHere && local ? (
        <LanAddresses
          host={local.host}
          port={local.localPort}
          spacePort={forward.port}
          onListenOn={(bindAddress) => void share(true, bindAddress)}
          busy={sharing !== null}
        />
      ) : shared && !runsHere ? (
        <li className="ml-11 list-none rounded-sm bg-well px-3 py-2 text-micro text-ink-muted">
          Shared on the local network from {deviceWords(forward, local).toLowerCase()}
          {forward.bindAddress ? `, on ${forward.bindAddress}` : ""}. {elsewhere}
        </li>
      ) : null}
      {focused && state === "local" ? (
        <li className="ml-11 list-none">
          <div
            ref={note}
            tabIndex={-1}
            className="rounded-sm bg-well px-3 py-2 text-micro text-ink-muted outline-none ring-2 ring-splash/40"
          >
            {!lanSharing
              ? portTools.LAN_OFF_REASON
              : runsHere
                ? `Port ${forward.port} is on this computer only. Use Share on network to let other devices on your network open it.`
                : (elsewhere ?? `Port ${forward.port} is on this computer only.`)}
          </div>
        </li>
      ) : null}
      {confirmation.dialog}
    </>
  );
}

function ListeningRow({
  spaceId,
  listening,
  forwarded,
  onForward,
}: {
  spaceId: string;
  listening: ListeningPort;
  forwarded: boolean;
  onForward: (() => void) | undefined;
}) {
  const preview = portTools.portPreviewPath(spaceId, listening.port);
  return (
    <ListRow
      stackTrailing
      title={<span className="font-mono">{listening.port}</span>}
      detail={
        listening.jobId ? (
          <>
            {listening.processName}, started by{" "}
            <Link className="underline" to={`/spaces/${spaceId}/jobs/${listening.jobId}`}>
              {listening.jobTitle ?? "a job"}
            </Link>
          </>
        ) : (
          `${listening.processName}, run by ${listening.user}`
        )
      }
      trailing={
        <>
          <a
            className="inline-flex h-8 items-center rounded-sm px-3 text-ui font-medium text-ink-muted hover:bg-wash hover:text-ink coarse:h-11"
            href={preview}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open a private preview of port ${listening.port}`}
          >
            Preview
          </a>
          {forwarded ? (
            <Chip tone="success">Forwarded</Chip>
          ) : onForward ? (
            <Button size="sm" variant="tonal" onClick={onForward}>
              Forward
            </Button>
          ) : null}
        </>
      }
    />
  );
}

function PortSettings({
  spaceId,
  settings,
  inApp,
  lanSharing,
}: {
  spaceId: string;
  settings: portTools.PortSettings;
  inApp: boolean;
  lanSharing: boolean;
}) {
  const save = useToolMutation("ports.settings", { space: spaceId });
  const confirmation = useLanConfirmation();
  return (
    <Group title="Settings" note="Yours alone, for this space.">
      <SettingsList label="Port forwarding settings">
        <SettingRow
          label="Always forward ports from this space"
          hint={
            inApp
              ? "When a job starts a server, forward it to this computer without asking."
              : "When a job starts a server while this space is open, forward it on the TurnPanel server without asking."
          }
        >
          <Switch
            label="Always forward ports from this space"
            checked={settings.autoForward}
            disabled={save.isPending}
            onCheckedChange={(autoForward) => save.mutate({ autoForward })}
          />
        </SettingRow>
        <SettingRow
          label="Agents may forward ports"
          hint="Off: an agent asks you first, every time until you allow it once."
        >
          <Switch
            label="Agents may forward ports"
            checked={settings.agentAllowed}
            disabled={save.isPending}
            onCheckedChange={(agentAllowed) => save.mutate({ agentAllowed })}
          />
        </SettingRow>
        {inApp && lanSharing ? (
          <SettingRow
            label="Share forwards on my local network"
            hint="Forwards you add here start shared with other devices on your network. Ports forwarded automatically or by agents always stay on this computer."
          >
            <Switch
              label="Share forwards on my local network"
              checked={settings.lanByDefault}
              disabled={save.isPending}
              onCheckedChange={(lanByDefault) =>
                lanByDefault
                  ? confirmation.ask(() => save.mutate({ lanByDefault }))
                  : save.mutate({ lanByDefault })
              }
            />
          </SettingRow>
        ) : null}
      </SettingsList>
      {confirmation.dialog}
      <Outcome error={save.error} />
    </Group>
  );
}

function ForwardDialog({
  spaceId,
  serverHost,
  open,
  initialPort,
  lanSharing,
  lanByDefault,
  onOpenChange,
}: {
  spaceId: string;
  serverHost: { name: string; addresses: string[] } | undefined;
  open: boolean;
  initialPort: number | undefined;
  /** The organization allows sharing on the local network. */
  lanSharing: boolean;
  /** The person's "Share forwards on my local network": the box starts ticked. */
  lanByDefault: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const ctx = useForwardingContext();
  const api = useApi();
  const client = useQueryClient();
  const [host, setHost] = useState<"server" | "device">(ctx ? "device" : "server");
  const onDevice = host === "device" && ctx !== null;
  const [port, setPort] = useState(initialPort ? String(initialPort) : "");
  const [localPort, setLocalPort] = useState("");
  const [keep, setKeep] = useState(false);
  const [lanTouched, setAllowLan] = useState<boolean | null>(null);
  const allowLan = lanSharing && (lanTouched ?? (onDevice && lanByDefault && lanConfirmed()));
  const [bindAddress, setBindAddress] = useState("");
  const addresses = useLanAddresses(open && allowLan);
  const confirmation = useLanConfirmation(
    onDevice ? undefined : (serverHost?.name ?? "the TurnPanel server"),
  );
  const [error, setError] = useState<Error | null>(null);
  const [pending, setPending] = useState(false);

  const parse = (v: string) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
  };
  const portNumber = parse(port);
  const localNumber = localPort.trim() === "" ? undefined : parse(localPort);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!portNumber || localNumber === null) return;
    setPending(true);
    setError(null);
    try {
      const input = {
        port: portNumber,
        ...(localNumber ? { localPort: localNumber } : {}),
        keep,
        allowLan,
        ...(allowLan && bindAddress ? { bindAddress } : {}),
      };
      if (onDevice && ctx) {
        const local = await forwardHere(ctx, spaceId, input);
        toast({ title: `Port ${portNumber} is on localhost:${local.localPort}`, tone: "success" });
      } else {
        const result = await api.callTool("ports.forward", { ...input, host: "server" }, { space: spaceId });
        await client.invalidateQueries({ queryKey: ["tool", "ports.list", spaceId] });
        if (result.forward.execution?.error) throw new Error(result.forward.execution.error);
        toast({
          title: `Port ${portNumber} forwarded on ${serverHost?.name ?? "the server"}`,
          tone: "success",
        });
      }
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setPending(false);
    }
  };

  return (
    <FormDialog open={open} onOpenChange={onOpenChange} title="Forward a port">
      <form className="flex flex-col gap-4" onSubmit={(e) => void submit(e)}>
        <Labeled
          label="Forwarding host"
          hint="Localhost belongs to the selected host. A remote server cannot bind your computer."
        >
          <select
            className={field}
            value={host}
            onChange={(e) => {
              setHost(e.target.value as "server" | "device");
              setAllowLan(false);
              setBindAddress("");
            }}
          >
            {ctx ? <option value="device">This computer (desktop app)</option> : null}
            <option value="server">TurnPanel server: {serverHost?.name ?? "this node"}</option>
          </select>
        </Labeled>
        <Labeled
          label="Port in the space"
          error={port !== "" && !portNumber ? "Use a number from 1 to 65535." : null}
          hint={"Any TCP service: a web server, an API, a database, a debugger."}
        >
          <input
            className={`${field} font-mono`}
            inputMode="numeric"
            value={port}
            onChange={(e) => setPort(e.target.value.trim())}
          />
        </Labeled>
        {
          <>
            <Labeled
              label="Port on forwarding host (optional)"
              error={localNumber === null ? "Use a number from 1 to 65535, or leave it empty." : null}
              hint={
                onDevice
                  ? "The same as the space by default, or the next free one."
                  : "The same as the space by default. Choose another if it is in use on the server."
              }
            >
              <input
                className={`${field} font-mono`}
                inputMode="numeric"
                value={localPort}
                onChange={(e) => setLocalPort(e.target.value.trim())}
              />
            </Labeled>
            <Check
              label="Keep it"
              hint={
                onDevice
                  ? "Open it again the next time the app opens."
                  : "Restore it after a server restart. Otherwise it ends with the server process."
              }
              checked={keep}
              onCheckedChange={setKeep}
            />
            {lanSharing ? (
              <Check
                label="Share on local network"
                hint={`Other devices on your network can open it too. ${LAN_WARNING}`}
                checked={allowLan}
                onCheckedChange={(on) =>
                  on ? confirmation.ask(() => setAllowLan(true)) : setAllowLan(false)
                }
              />
            ) : (
              <p className="text-micro text-ink-subtle">
                Sharing on your local network is off: your organization turned it off. It listens on this
                computer only.
              </p>
            )}
            {allowLan ? (
              <Labeled
                label="Listen on"
                hint={
                  onDevice
                    ? "Every network this computer is on, or only one of them."
                    : "A private LAN address on the server."
                }
              >
                <select
                  className={field}
                  value={bindAddress}
                  onChange={(e) => setBindAddress(e.target.value)}
                >
                  <option value="">{onDevice ? "Every network" : "First private LAN address"}</option>
                  {(onDevice
                    ? (addresses ?? [])
                    : (serverHost?.addresses ?? [])
                        .filter((a) => !portTools.isLoopback(a))
                        .map((address) => ({ address, interface: "server", vpn: false }))
                  ).map((a) => (
                    <option key={a.address} value={a.address}>
                      {a.address} ({a.interface}
                      {a.vpn ? ", VPN" : ""})
                    </option>
                  ))}
                </select>
              </Labeled>
            ) : null}
          </>
        }
        <Outcome error={error} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!portNumber || localNumber === null || pending}>
            {pending ? "Forwarding" : "Forward"}
          </Button>
        </div>
      </form>
      {confirmation.dialog}
    </FormDialog>
  );
}
