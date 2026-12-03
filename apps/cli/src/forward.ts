import { randomBytes } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { ApiError, portTools } from "@turnpanel/api";

/** How many ports past the one asked for are tried before the system picks any free one. */
const NEXT_TRIES = 20;

export interface LocalForward {
  /** The port this computer listens on. */
  port: number;
  host: string;
  /** Open connections now. */
  connections(): number;
  close(): Promise<void>;
}

export interface ForwardOptions {
  /** The organization's address, such as https://turnpanel.example.org. */
  url: string;
  /** Sent with each tunnel's handshake: the CLI's credential. */
  headers: Record<string, string>;
  spaceId: string;
  port: number;
  /** The port wanted on this computer; the space's by default. */
  localPort?: number;
  /** Listen on every interface instead of only 127.0.0.1. */
  allowLan?: boolean;
  /** Told when a connection can't reach the space, with the server's reason. */
  onProblem?: (message: string) => void;
}

function listenOn(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const failed = (e: Error) => {
      server.off("listening", ok);
      reject(e);
    };
    const ok = () => {
      server.off("error", failed);
      resolve((server.address() as { port: number }).port);
    };
    server.once("error", failed);
    server.once("listening", ok);
    server.listen(port, host);
  });
}

/** Binds the port asked for, or the next free one after it, or any free one. */
export async function bindNextFree(server: Server, wanted: number, host: string): Promise<number> {
  for (let p = wanted; p < Math.min(wanted + NEXT_TRIES, 65536); p++) {
    try {
      return await listenOn(server, p, host);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // Taken, or a port below 1024 that needs privileges here: try the next one.
      if (code !== "EADDRINUSE" && code !== "EACCES") throw e;
    }
  }
  return listenOn(server, 0, host);
}

/**
 * Listens on this computer and carries each connection to the port in the space, one WebSocket tunnel per
 * connection (vm-networking.md section 5a). Any TCP protocol works: HTTP, WebSockets, databases, debuggers.
 */
export async function startLocalForward(o: ForwardOptions): Promise<LocalForward> {
  const tunnelUrl = `${o.url.replace(/^http/, "ws").replace(/\/$/, "")}${portTools.portTunnelPath(o.spaceId, o.port)}`;
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    open.add(socket);
    socket.pause();
    // Node's WebSocket takes request headers as a second argument, which the browser's doesn't.
    const ws = new WebSocket(tunnelUrl, { headers: o.headers } as unknown as string[]);
    ws.binaryType = "arraybuffer";
    let opened = false;
    ws.addEventListener("open", () => {
      opened = true;
      socket.on("data", (chunk) => ws.send(chunk));
      socket.resume();
    });
    ws.addEventListener("message", (e) => {
      socket.write(Buffer.from(e.data as ArrayBuffer));
    });
    ws.addEventListener("error", () => {
      if (!opened)
        o.onProblem?.(
          `Couldn't open the tunnel to port ${o.port}. If the space is starting, this resumes on the next connection.`,
        );
    });
    ws.addEventListener("close", (e) => {
      if (e.code === 1011 && e.reason) o.onProblem?.(e.reason);
      socket.end();
    });
    const done = () => {
      open.delete(socket);
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    };
    socket.on("end", done);
    socket.on("close", done);
    socket.on("error", done);
  });
  const host = o.allowLan ? "0.0.0.0" : "127.0.0.1";
  const port = await bindNextFree(server, o.localPort ?? o.port, host);
  return {
    port,
    host,
    connections: () => open.size,
    close: async () => {
      for (const s of open) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A device id for one run of `turnpanel forward`: its forward is its own and goes when it stops. */
export function cliDevice(): string {
  return `cli-${randomBytes(6).toString("hex")}`;
}

export function parsePort(value: string | undefined, what: string): number {
  const n = Number(value);
  if (!value || !Number.isInteger(n) || n < 1 || n > 65535)
    throw new ApiError(
      "invalid_input",
      `${what} must be a number from 1 to 65535${value ? `, not ${value}` : ""}.`,
    );
  return n;
}
