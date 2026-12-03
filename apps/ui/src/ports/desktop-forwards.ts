import { portTools } from "@turnpanel/api";
import { randomId } from "../design/random-id";
import { type TauriGlobal, tauri } from "../shell/desktop";

/**
 * Port forwards inside the desktop app (vm-networking.md section 5a). The shell listens on this computer
 * (apps/desktop/src-tauri/src/forward.rs) and tells this page about each connection; the page carries it to the space
 * over the organization's tunnel, one WebSocket per connection, signed in as the person already is. So a forward
 * works the same with this computer's own server or a team's, and needs nothing installed.
 */

export const forwardId = (spaceId: string, port: number) => `${spaceId}:${port}`;

export interface LocalForward {
  id: string;
  spaceId: string;
  port: number;
  /** The port this computer listens on. */
  localPort: number;
  /**
   * Where it listens: 127.0.0.1, or, shared on the local network, `::` (every interface, IPv6 and IPv4), `0.0.0.0`
   * (every interface, IPv4 only) or one address of this computer.
   */
  host: string;
  /** Another window of the app carries it. */
  elsewhere: boolean;
  connections: number;
  bytesIn: number;
  bytesOut: number;
  /** When bytes last moved, for the traffic light. */
  lastActive: number;
  /** Why the last connection couldn't reach the space, until one does. */
  problem: string | null;
}

/** One of this computer's addresses another device could use (`forward_lan_addresses`), best first. */
export interface LanAddress {
  address: string;
  ipv6: boolean;
  /** The interface's name as the system gives it: en0, wlan0, Wi-Fi. */
  interface: string;
  /** A VPN or other tunnel: devices on the same Wi-Fi can't use it. */
  vpn: boolean;
  /** The address this computer's traffic leaves from now. */
  active: boolean;
}

/** Where a forward listens, as the server keeps it: shared or not, and on one address or every interface. */
export interface LanChoice {
  allowLan: boolean;
  bindAddress: string | null;
}

/** What a listener's host means: 127.0.0.1 is this computer only; `::` and `0.0.0.0` are every interface. */
export function lanOf(host: string): LanChoice {
  if (host === "127.0.0.1" || host === "::1") return { allowLan: false, bindAddress: null };
  if (host === "::" || host === "0.0.0.0") return { allowLan: true, bindAddress: null };
  return { allowLan: true, bindAddress: host };
}

/** Whether a listener on `host` is where the server says the forward should be. */
export function sameLan(host: string, want: LanChoice): boolean {
  const have = lanOf(host);
  if (have.allowLan !== want.allowLan) return false;
  return !have.allowLan || have.bindAddress === (want.bindAddress ?? null);
}

/** The addresses another device can use for a listener on `host`, from this computer's addresses. */
export function reachableAt(host: string, addresses: readonly LanAddress[]): LanAddress[] {
  const lan = lanOf(host);
  if (!lan.allowLan) return [];
  if (lan.bindAddress) return addresses.filter((a) => a.address === lan.bindAddress);
  return host === "0.0.0.0" ? addresses.filter((a) => !a.ipv6) : [...addresses];
}

interface Opened {
  port: number;
  host: string;
  owner: string;
  existing: boolean;
  mine: boolean;
}

type ShellEvent =
  | { kind: "accept"; id: string; conn: number }
  | { kind: "data"; conn: number; data: string }
  | { kind: "end"; conn: number };

interface Conn {
  forward: string;
  ws: WebSocket;
  open: boolean;
  queued: Uint8Array<ArrayBuffer>[];
  /** Writes to the shell go one after another, so bytes keep their order. */
  writing: Promise<unknown>;
}

export function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export class DesktopForwards {
  private readonly forwards = new Map<string, LocalForward>();
  private readonly conns = new Map<number, Conn>();
  private readonly listeners = new Set<() => void>();
  private snapshot: readonly LocalForward[] = [];
  private listening: Promise<unknown> | undefined;

  constructor(
    private readonly shell: TauriGlobal,
    /** This page's origin, which the tunnels go to. */
    private readonly origin: string,
    private readonly makeSocket: (url: string) => WebSocket = (url) => new WebSocket(url),
  ) {}

  private changed(): void {
    this.snapshot = [...this.forwards.values()].sort((a, b) => a.id.localeCompare(b.id));
    for (const l of this.listeners) l();
  }

  private patch(id: string, fields: Partial<LocalForward>): void {
    const f = this.forwards.get(id);
    if (!f) return;
    this.forwards.set(id, { ...f, ...fields });
    this.changed();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  list = (): readonly LocalForward[] => this.snapshot;

  get(spaceId: string, port: number): LocalForward | undefined {
    return this.forwards.get(forwardId(spaceId, port));
  }

  private start(): Promise<unknown> {
    this.listening ??= this.shell.event.listen<ShellEvent>("turnpanel:forward", (e) =>
      this.onShell(e.payload),
    );
    return this.listening;
  }

  /** Starts listening for a forward (or finds it open already) and returns where. */
  async open(
    spaceId: string,
    port: number,
    opts: { localPort?: number | null; allowLan?: boolean; bindAddress?: string | null } = {},
  ): Promise<LocalForward> {
    await this.start();
    const id = forwardId(spaceId, port);
    const opened = await this.shell.core.invoke<Opened>("forward_open", {
      id,
      port: opts.localPort ?? port,
      allowLan: opts.allowLan === true,
      ...(opts.allowLan && opts.bindAddress ? { bindAddress: opts.bindAddress } : {}),
    });
    const prev = this.forwards.get(id);
    const next: LocalForward = {
      id,
      spaceId,
      port,
      localPort: opened.port,
      host: opened.host,
      elsewhere: !opened.mine,
      connections: prev?.connections ?? 0,
      bytesIn: prev?.bytesIn ?? 0,
      bytesOut: prev?.bytesOut ?? 0,
      lastActive: prev?.lastActive ?? 0,
      problem: prev?.problem ?? null,
    };
    this.forwards.set(id, next);
    this.changed();
    return next;
  }

  /**
   * Shares an open forward on the local network or takes it back to this computer only, on the same port. Its
   * connections carry on. When the port is taken where it should go, the shell leaves it where it was and throws.
   */
  async rebind(spaceId: string, port: number, to: LanChoice): Promise<LocalForward> {
    const id = forwardId(spaceId, port);
    const opened = await this.shell.core.invoke<Opened>("forward_rebind", {
      id,
      allowLan: to.allowLan,
      ...(to.allowLan && to.bindAddress ? { bindAddress: to.bindAddress } : {}),
    });
    this.patch(id, { host: opened.host, localPort: opened.port });
    const f = this.forwards.get(id);
    if (!f) throw new Error(`Port ${port} isn't forwarded in this window.`);
    return f;
  }

  /** This computer's addresses on its networks, best first. */
  lanAddresses(): Promise<LanAddress[]> {
    return this.shell.core.invoke<LanAddress[]>("forward_lan_addresses");
  }

  /** Stops listening and ends the forward's connections. */
  async close(spaceId: string, port: number): Promise<void> {
    const id = forwardId(spaceId, port);
    for (const [conn, c] of this.conns) {
      if (c.forward !== id) continue;
      this.conns.delete(conn);
      c.ws.close();
    }
    this.forwards.delete(id);
    this.changed();
    await this.shell.core.invoke("forward_close", { id });
  }

  /** Which of `ids` the app opened since it started: a forward it never opened was left from an earlier run. */
  async openedThisRun(ids: string[]): Promise<Set<string>> {
    const out = await this.shell.core.invoke<{ seen: string[] }>("forward_list", { ids });
    return new Set(out.seen);
  }

  private onShell(e: ShellEvent): void {
    if (e.kind === "accept") {
      this.accept(e.id, e.conn);
      return;
    }
    const c = this.conns.get(e.conn);
    if (!c) return;
    if (e.kind === "end") {
      this.conns.delete(e.conn);
      c.ws.close();
      return;
    }
    const bytes = fromBase64(e.data);
    const f = this.forwards.get(c.forward);
    if (f) this.patch(f.id, { bytesOut: f.bytesOut + bytes.length, lastActive: Date.now() });
    if (c.open) c.ws.send(bytes);
    else c.queued.push(bytes);
  }

  private accept(id: string, conn: number): void {
    const f = this.forwards.get(id);
    if (!f) {
      void this.shell.core.invoke("forward_end", { conn });
      return;
    }
    const url = `${this.origin.replace(/^http/, "ws")}${portTools.portTunnelPath(f.spaceId, f.port)}`;
    const ws = this.makeSocket(url);
    ws.binaryType = "arraybuffer";
    const c: Conn = { forward: id, ws, open: false, queued: [], writing: Promise.resolve() };
    this.conns.set(conn, c);
    this.patch(id, { connections: f.connections + 1 });
    ws.addEventListener("open", () => {
      c.open = true;
      for (const b of c.queued) ws.send(b);
      c.queued = [];
      this.patch(id, { problem: null });
    });
    ws.addEventListener("message", (m) => {
      const bytes = new Uint8Array(m.data as ArrayBuffer);
      const now = this.forwards.get(id);
      if (now) this.patch(id, { bytesIn: now.bytesIn + bytes.length, lastActive: Date.now() });
      c.writing = c.writing.then(() =>
        this.shell.core.invoke("forward_write", { conn, data: toBase64(bytes) }).catch(() => undefined),
      );
    });
    ws.addEventListener("close", (ev) => {
      const now = this.forwards.get(id);
      if (now) {
        // A tunnel the server refused, or one closed because nothing listened: say so until one gets through.
        const problem = !c.open
          ? `Couldn't reach port ${f.port} in the space. If it is starting, the next connection resumes.`
          : ev.code === 1011 && ev.reason
            ? ev.reason
            : now.problem;
        this.patch(id, { connections: Math.max(0, now.connections - 1), problem });
      }
      this.conns.delete(conn);
      void c.writing.then(() => this.shell.core.invoke("forward_end", { conn }).catch(() => undefined));
    });
  }
}

let shared: DesktopForwards | null | undefined;

/** The app's forwards, or null in a browser, which can't listen on the person's computer. */
export function desktopForwards(): DesktopForwards | null {
  if (shared !== undefined) return shared;
  const shell = tauri();
  shared = shell ? new DesktopForwards(shell, window.location.origin) : null;
  return shared;
}

/** For tests. */
export function resetDesktopForwards(next?: DesktopForwards | null): void {
  shared = next;
}

const DEVICE_KEY = "turnpanel.device";
let memoryDevice: string | undefined;

/** This app's own device id on this organization, made once and kept, so each device runs only its own forwards. */
export function deviceId(): string {
  try {
    const kept = window.localStorage.getItem(DEVICE_KEY);
    if (kept && portTools.DEVICE_ID.test(kept)) return kept;
    const made = `app-${randomId().replaceAll("-", "").slice(0, 16)}`;
    window.localStorage.setItem(DEVICE_KEY, made);
    return made;
  } catch {
    memoryDevice ??= `app-${randomId().replaceAll("-", "").slice(0, 16)}`;
    return memoryDevice;
  }
}
