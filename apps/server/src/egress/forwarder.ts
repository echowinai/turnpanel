import http from "node:http";
import { createServer } from "node:net";
import { ApiError } from "@turnpanel/api";

/** The guest's fixed address on its gvproxy network (vm-networking.md §2). */
export const GUEST_ADDRESS = "192.168.127.2";

export interface Exposed {
  /** The port on the host's loopback that reaches the guest port. */
  hostPort: number;
  close(): Promise<void>;
}

/** How a guest port is reached from the host. The only implementation is gvproxy's forwarder. */
export interface GuestForwarder {
  expose(spaceId: string, guestPort: number, opts?: { hostPort?: number }): Promise<Exposed>;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

function call(socketPath: string, path: string, body: unknown): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      {
        socketPath,
        path,
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.setTimeout(3000, () => req.destroy(new Error("The space network helper timed out.")));
    req.once("error", reject);
    req.end(data);
  });
}

/**
 * Exposes a guest port on the host's loopback through the space's gvproxy services API
 * (`/services/forwarder/expose`), which the runtime starts with `-services unix://<socket>`.
 */
export class GvproxyForwarder implements GuestForwarder {
  /** `apiSocket` is the space's gvproxy services socket, or undefined while its VM is not running. */
  constructor(private readonly apiSocket: (spaceId: string) => string | undefined) {}

  async expose(spaceId: string, guestPort: number, opts: { hostPort?: number } = {}): Promise<Exposed> {
    const socket = this.apiSocket(spaceId);
    if (!socket) throw new ApiError("space_offline", "The space is not running. Start it, then try again.");
    const hostPort = opts.hostPort ?? (await freePort());
    const local = `127.0.0.1:${hostPort}`;
    let res: { status: number; text: string };
    try {
      res = await call(socket, "/services/forwarder/expose", {
        local,
        remote: `${GUEST_ADDRESS}:${guestPort}`,
        protocol: "tcp",
      });
    } catch {
      throw new ApiError(
        "unavailable",
        "The space's network helper did not answer. Restart the space and try again.",
      );
    }
    if (res.status === 400 && /already|in use/i.test(res.text)) {
      throw new ApiError(
        "conflict",
        `Port ${hostPort} on this machine is already in use. Close what uses it and try again.`,
      );
    }
    if (res.status >= 300) {
      throw new ApiError(
        "unavailable",
        `The space's network helper refused to forward port ${guestPort} (${res.text.trim()}).`,
      );
    }
    let closed = false;
    return {
      hostPort,
      close: async () => {
        if (closed) return;
        closed = true;
        const s = this.apiSocket(spaceId);
        if (s)
          await call(s, "/services/forwarder/unexpose", { local, protocol: "tcp" }).catch(() => undefined);
      },
    };
  }
}
