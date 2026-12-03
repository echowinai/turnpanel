import { connect, createServer, type Server, type Socket } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import { portTools } from "@turnpanel/api";

type Forward = portTools.PortForwardOut;
type Execution = portTools.ForwardExecution;
export interface ServerForwardRequest {
  personId: string;
  forward: Forward;
}
interface Listener {
  signature: string;
  execution: Execution;
  server: Server | undefined;
  sockets: Set<Socket>;
}

/** Only loopback and private LAN addresses are supported. Never bind a public or wildcard interface. */
export function serverAddresses(): string[] {
  const privateAddress = (a: string) =>
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a) || /^f[cd][\da-f]{2}:/i.test(a);
  return [
    "127.0.0.1",
    ...new Set(
      Object.values(networkInterfaces()).flatMap((list) =>
        (list ?? []).filter((n) => !n.internal && privateAddress(n.address)).map((n) => n.address),
      ),
    ),
  ];
}

const keyOf = (personId: string, f: { spaceId: string; port: number }) =>
  `${personId}:${f.spaceId}:${f.port}`;
const words = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Server-owned TCP listeners. Desired choices are stored by PortForwarding; effective state lives only here. */
export class ServerForwards {
  private readonly listeners = new Map<string, Listener>();
  private queue = Promise.resolve();
  private stopped = false;
  constructor(
    private readonly d: {
      requests(): ServerForwardRequest[];
      /** Reuses the tunnel's broker, ownership, node and runtime checks, including on every accepted connection. */
      reach(personId: string, spaceId: string, port: number): Promise<number>;
      changed(personId: string, spaceId: string): void;
      /** Probe inside a VM/container, since the gvproxy TCP accept alone cannot prove guest reachability. */
      probe?(spaceId: string, port: number): Promise<boolean>;
      name?: string;
      addresses?: () => string[];
    },
  ) {}

  host(): { name: string; addresses: string[] } {
    return { name: this.d.name ?? hostname(), addresses: (this.d.addresses ?? serverAddresses)() };
  }

  execution(personId: string, f: Forward): Execution {
    return (
      this.listeners.get(keyOf(personId, f))?.execution ?? {
        state: f.status === "pending" ? "pending" : "binding",
        host: this.host().name,
        bindAddress: null,
        port: null,
        url: null,
        error: null,
      }
    );
  }

  /** Serialized, including tool calls, policy revocation and the periodic reconnect probe. */
  sync(): Promise<void> {
    this.queue = this.queue.catch(() => {}).then(() => this.reconcile());
    return this.queue;
  }

  private close(l: Listener): Promise<void> {
    for (const socket of l.sockets) socket.destroy();
    l.sockets.clear();
    const server = l.server;
    l.server = undefined;
    return new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));
  }

  private async target(personId: string, f: Forward): Promise<number> {
    const target = await this.d.reach(personId, f.spaceId, f.port);
    if (this.d.probe && !(await this.d.probe(f.spaceId, f.port)))
      throw new Error(
        `Nothing answered on port ${f.port} at the space interface. Bind its service to 0.0.0.0 and retry.`,
      );
    // A bound relay alone is not readiness: establish a connection to the space service too.
    await new Promise<void>((resolve, reject) => {
      const probe = connect({ host: "127.0.0.1", port: target });
      probe.setTimeout(1500, () =>
        probe.destroy(
          new Error(`Nothing answered on port ${f.port} in the space. Start its service and retry.`),
        ),
      );
      probe.once("error", reject);
      probe.once("connect", () => {
        probe.destroy();
        resolve();
      });
    });
    return target;
  }

  private async reconcile(): Promise<void> {
    if (this.stopped) return;
    const wanted = this.d.requests();
    const keys = new Set(wanted.map(({ personId, forward }) => keyOf(personId, forward)));
    for (const [key, l] of this.listeners)
      if (!keys.has(key)) {
        await this.close(l);
        this.listeners.delete(key);
      }
    for (const { personId, forward: f } of wanted) {
      const key = keyOf(personId, f);
      const host = this.host();
      const address = f.allowLan
        ? (f.bindAddress ?? host.addresses.find((a) => !portTools.isLoopback(a)))
        : "127.0.0.1";
      const signature = JSON.stringify([address, f.localPort, f.allowLan, f.status]);
      let l = this.listeners.get(key);
      const before = JSON.stringify(l?.execution);
      if (!l) {
        l = {
          server: undefined,
          signature,
          sockets: new Set(),
          execution: {
            state: "binding",
            host: host.name,
            bindAddress: null,
            port: null,
            url: null,
            error: null,
          },
        };
        this.listeners.set(key, l);
      }
      if (l.signature !== signature || f.status === "pending") {
        await this.close(l);
        l.signature = signature;
        l.execution = {
          ...l.execution,
          state: f.status === "pending" ? "pending" : "binding",
          bindAddress: null,
          port: null,
          url: null,
          error: null,
        };
      }
      if (f.status !== "pending") {
        try {
          if (!address || !host.addresses.includes(address) || (f.allowLan && portTools.isLoopback(address)))
            throw new Error(
              "Choose a current private LAN address of the forwarding server. Public and wildcard addresses are not supported.",
            );
          await this.target(personId, f);
          if (!l.server) await this.listen(l, personId, f, address);
          l.execution = { ...l.execution, state: "listening", error: null };
        } catch (e) {
          await this.close(l);
          const code = (e as NodeJS.ErrnoException).code;
          const disconnected = code === "space_offline" || code === "unavailable";
          l.execution = {
            state: disconnected ? "disconnected" : "failed",
            host: host.name,
            bindAddress: null,
            port: null,
            url: null,
            error:
              code === "EADDRINUSE"
                ? `Port ${f.localPort ?? f.port} is in use on ${host.name}. Choose another host port.`
                : code === "EACCES"
                  ? "Permission denied binding this server port. Choose a port above 1023 or ask the server administrator."
                  : code === "ECONNREFUSED"
                    ? `Nothing answered on port ${f.port} in the space. Start its service and retry.`
                    : `Forwarding on ${host.name} failed: ${words(e)}`,
          };
        }
      }
      if (before !== JSON.stringify(l.execution)) this.d.changed(personId, f.spaceId);
    }
  }

  private async listen(l: Listener, personId: string, f: Forward, address: string): Promise<void> {
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      l.sockets.add(socket);
      socket.on("error", () => socket.destroy());
      socket.once("close", () => l.sockets.delete(socket));
      void this.d
        .reach(personId, f.spaceId, f.port)
        .then((target) => {
          if (socket.destroyed || !l.server) {
            socket.destroy();
            return;
          }
          const upstream = connect({ host: "127.0.0.1", port: target, allowHalfOpen: true });
          l.sockets.add(upstream);
          upstream.setTimeout(10_000, () => upstream.destroy());
          upstream.once("connect", () => upstream.setTimeout(0));
          upstream.on("error", () => socket.destroy());
          upstream.once("close", () => {
            l.sockets.delete(upstream);
            // Normal EOF must drain through the pipe before the client socket closes.
            if (!upstream.readableEnded) socket.destroy();
          });
          socket.once("close", () => upstream.destroy());
          socket.pipe(upstream).pipe(socket);
        })
        .catch(() => socket.destroy());
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: address, port: f.localPort ?? f.port, exclusive: true }, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    l.server = server;
    server.on("error", () => {
      void this.close(l);
    });
    const port = (server.address() as { port: number }).port;
    l.execution = {
      state: "listening",
      host: this.host().name,
      bindAddress: address,
      port,
      url: `http://${address.includes(":") ? `[${address}]` : address}:${port}`,
      error: null,
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.queue;
    await Promise.all([...this.listeners.values()].map((l) => this.close(l)));
    this.listeners.clear();
  }
}
