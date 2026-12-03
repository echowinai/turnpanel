import { ArrowTopRightOnSquareIcon, ClipboardDocumentIcon, QrCodeIcon } from "@heroicons/react/24/outline";
import type { portTools } from "@turnpanel/api";
import { type ReactNode, type Ref, useEffect, useId, useState } from "react";
import { encode } from "uqr";
import { field, IconButton } from "../design/button";
import { copyText } from "../design/clipboard";
import { ConfirmDialog, FormDialog, type Tone } from "../design/kit";
import { openExternal } from "../shell/desktop";
import { type LanAddress, lanOf, reachableAt } from "./desktop-forwards";
import { useForwardingContext } from "./usePorts";

/**
 * Sharing a forward on the local network (vm-networking.md section 5a, ticket #139): the confirmation the first
 * time, the addresses other devices use with a QR code, and what to do about a firewall prompt.
 */

/** What the confirmation says, wherever sharing is turned on. */
export const LAN_WARNING = "Anyone on your network can reach this port. Only use it on networks you trust.";

const KEY = "turnpanel.lanShareConfirmed";

/** Whether the person confirmed sharing on this device before: then turning it on doesn't ask again. */
export function lanConfirmed(): boolean {
  try {
    return globalThis.localStorage?.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

function rememberLan(): void {
  try {
    globalThis.localStorage?.setItem(KEY, "1");
  } catch {
    // Storage full or off: it asks again next time, which is the safe way round.
  }
}

/** What the computer's firewall may do the first time a port listens on the network, by platform. */
export function firewallHint(
  platform: string = typeof navigator === "undefined" ? "" : navigator.platform || navigator.userAgent,
): string {
  if (/mac/i.test(platform))
    return "The first time, macOS may ask whether TurnPanel may accept incoming connections. Choose Allow, or other devices can't connect. You can change it in System Settings > Network > Firewall.";
  if (/win/i.test(platform))
    return "The first time, Windows Defender Firewall may ask whether TurnPanel may use your network. Allow it on private networks, or other devices can't connect.";
  return "If another device can't connect, check that this computer's firewall lets other devices reach the port.";
}

/** The address to open on another device: IPv6 addresses go in brackets. */
export const lanUrl = (address: string, port: number) =>
  `http://${address.includes(":") ? `[${address}]` : address}:${port}`;

/**
 * Asks before sharing the first time on this device. `ask` runs `go` at once once confirmed before, else after the
 * person confirms; render `dialog` once.
 */
export function useLanConfirmation(host?: string): { ask: (go: () => void) => void; dialog: ReactNode } {
  const [pending, setPending] = useState<(() => void) | null>(null);
  const ask = (go: () => void) => {
    if (!host && lanConfirmed()) go();
    else setPending(() => go);
  };
  const dialog = (
    <ConfirmDialog
      open={pending !== null}
      onOpenChange={(open) => !open && setPending(null)}
      title={host ? `Share on ${host} network?` : "Share on your local network?"}
      confirmLabel="Share"
      onConfirm={() => {
        if (!host) rememberLan();
        const go = pending;
        setPending(null);
        go?.();
      }}
    >
      <p>{LAN_WARNING}</p>
      <p>
        {host
          ? `This exposes the service on the LAN of ${host}, not your browser device. Check that host firewall and the service authentication before sharing.`
          : firewallHint()}
      </p>
    </ConfirmDialog>
  );
  return { ask, dialog };
}

/** This computer's addresses, read when shown; empty in a browser or an app without the command yet. */
export function useLanAddresses(enabled = true): LanAddress[] | null {
  const ctx = useForwardingContext();
  const [addresses, setAddresses] = useState<LanAddress[] | null>(null);
  useEffect(() => {
    if (!ctx || !enabled) return;
    let live = true;
    ctx.fw.lanAddresses().then(
      (found) => live && setAddresses(found),
      () => live && setAddresses([]),
    );
    return () => {
      live = false;
    };
  }, [ctx, enabled]);
  return addresses;
}

/** A QR code as SVG squares, so a phone's camera opens the address. */
export function QrCode({ text, label }: { text: string; label: string }) {
  const qr = encode(text, { ecc: "M", border: 2 });
  let path = "";
  qr.data.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) path += `M${x} ${y}h1v1h-1z`;
    });
  });
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${qr.size} ${qr.size}`}
      shapeRendering="crispEdges"
      className="size-56 rounded-sm bg-white"
    >
      <path d={path} fill="#000" />
    </svg>
  );
}

/**
 * Under a shared forward: the address other devices use (the active interface's first), copy, open and QR buttons,
 * the other addresses this computer has, which of its networks it listens on (all or one, `onListenOn`), and the
 * firewall note.
 */
export function LanAddresses({
  host,
  port,
  spacePort,
  onListenOn,
  busy = false,
}: {
  host: string;
  port: number;
  spacePort: number;
  /** Move it to every network (null) or one address of this computer. */
  onListenOn?: (bindAddress: string | null) => void;
  busy?: boolean;
}) {
  const all = useLanAddresses();
  const [qr, setQr] = useState<string | null>(null);
  if (all === null) return null;
  const addresses = reachableAt(host, all);
  const [best, ...rest] = addresses;
  const listenOn = lanOf(host).bindAddress ?? "";
  return (
    <li className="ml-11 flex flex-col gap-1 rounded-sm bg-well px-3 py-2 text-micro text-ink-muted">
      {onListenOn && all.length > 0 ? (
        <label className="flex flex-wrap items-center gap-2">
          <span>Listen on</span>
          <select
            className={`${field} !h-8 w-auto max-w-full text-micro`}
            value={listenOn}
            disabled={busy}
            aria-label={`Network port ${spacePort} is shared on`}
            onChange={(e) => onListenOn(e.target.value || null)}
          >
            <option value="">Every network</option>
            {all.map((a) => (
              <option key={a.address} value={a.address}>
                {a.address} ({a.interface}
                {a.vpn ? ", VPN" : ""})
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {best ? (
        <>
          <AddressLine address={best} port={port} primary onQr={setQr} />
          {rest.map((a) => (
            <AddressLine key={a.address} address={a} port={port} onQr={setQr} />
          ))}
        </>
      ) : (
        <span>
          This computer isn't on a network other devices can reach right now. Connect to Wi-Fi or a wired
          network.
        </span>
      )}
      <span>{firewallHint()}</span>
      <FormDialog
        open={qr !== null}
        onOpenChange={(open) => !open && setQr(null)}
        title="Open it on your phone"
      >
        {qr ? (
          <div className="flex flex-col items-center gap-3">
            <QrCode text={qr} label={`QR code for ${qr}`} />
            <code className="font-mono text-ui text-ink">{qr}</code>
            <p className="text-ui text-ink-muted">
              Scan it with a phone or tablet on the same network to open port {spacePort} of the space.
            </p>
          </div>
        ) : null}
      </FormDialog>
    </li>
  );
}

function AddressLine({
  address,
  port,
  primary = false,
  onQr,
}: {
  address: LanAddress;
  port: number;
  primary?: boolean;
  onQr: (url: string) => void;
}) {
  const url = lanUrl(address.address, port);
  const notes = [address.interface, address.vpn ? "VPN, not your local network" : null].filter(Boolean);
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className={`min-w-0 truncate font-mono ${primary ? "text-ui text-ink" : ""}`}>{url}</span>
      <span className="shrink-0 text-ink-subtle">{notes.join(", ")}</span>
      <span className="ml-auto flex shrink-0 items-center">
        <IconButton label={`Copy ${url}`} className="!size-8" onClick={() => void copyText(url, "Address")}>
          <ClipboardDocumentIcon className="size-4" aria-hidden="true" />
        </IconButton>
        <IconButton
          label={`Open ${url} in your browser`}
          className="!size-8"
          onClick={() => openExternal(url)}
        >
          <ArrowTopRightOnSquareIcon className="size-4" aria-hidden="true" />
        </IconButton>
        <IconButton label={`Show a QR code for ${url}`} className="!size-8" onClick={() => onQr(url)}>
          <QrCodeIcon className="size-4" aria-hidden="true" />
        </IconButton>
      </span>
    </span>
  );
}

/** What a sharing state looks like on a forward's row: its badge, and whether it is still settling. */
export const LAN_LOOK: Record<portTools.LanState, { chip: string | null; tone: Tone }> = {
  local: { chip: null, tone: "neutral" },
  requested: { chip: "Sharing asked", tone: "warning" },
  enabling: { chip: "Sharing…", tone: "info" },
  shared: { chip: "LAN", tone: "warning" },
  disabling: { chip: "Stopping sharing…", tone: "info" },
  failed: { chip: "LAN failed", tone: "danger" },
  unavailable: { chip: null, tone: "neutral" },
};

/** The note under a forward about its sharing: read out when it changes, at once when it failed. */
export function SharingNote({
  ref,
  failed,
  label,
  focused = false,
  children,
}: {
  ref?: Ref<HTMLDivElement>;
  failed: boolean;
  label: string;
  focused?: boolean;
  children: ReactNode;
}) {
  const id = useId();
  const props = {
    ref,
    tabIndex: -1,
    "aria-labelledby": id,
    className: `flex flex-col gap-2 rounded-sm bg-well px-3 py-2 text-micro text-ink-muted outline-none ${focused ? "ring-2 ring-splash/40" : ""}`,
  };
  const body = (
    <>
      <span id={id} className="sr-only">
        {label}
      </span>
      {children}
    </>
  );
  return failed ? (
    <div role="alert" {...props}>
      {body}
    </div>
  ) : (
    <div role="status" {...props}>
      {body}
    </div>
  );
}
