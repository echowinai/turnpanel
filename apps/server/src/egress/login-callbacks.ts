import { ApiError } from "@turnpanel/api";
import type { Exposed, GuestForwarder } from "./forwarder.js";

export interface LoginCallbackOptions {
  forwarder: GuestForwarder;
  /** How long a forward stays open if nobody closes it. */
  ttlMs?: number;
  setTimer?: (fn: () => void, ms: number) => () => void;
}

/**
 * Forwards a harness login's `localhost:<port>` callback from the host's loopback to the VM for the
 * length of the login (vm-networking.md §6). Only meaningful when the person's browser is on the
 * node itself; the caller decides that. The port is the same on both sides, because the harness
 * puts it in the redirect URL it gave the identity provider.
 */
export class LoginCallbacks {
  private readonly open = new Map<string, { exposed: Exposed; cancel: () => void }>();

  constructor(private readonly opts: LoginCallbackOptions) {}

  async forward(spaceId: string, port: number): Promise<{ close(): Promise<void> }> {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new ApiError(
        "invalid_input",
        `Port ${port} cannot be used for a login callback. Choose a port from 1024 to 65535.`,
      );
    }
    const key = `${spaceId}:${port}`;
    await this.close(spaceId, port);
    const exposed = await this.opts.forwarder.expose(spaceId, port, { hostPort: port });
    const setTimer =
      this.opts.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref();
        return () => clearTimeout(t);
      });
    const cancel = setTimer(() => void this.close(spaceId, port), this.opts.ttlMs ?? 10 * 60_000);
    this.open.set(key, { exposed, cancel });
    return { close: () => this.close(spaceId, port) };
  }

  async close(spaceId: string, port: number): Promise<void> {
    const key = `${spaceId}:${port}`;
    const entry = this.open.get(key);
    if (!entry) return;
    this.open.delete(key);
    entry.cancel();
    await entry.exposed.close();
  }

  async closeSpace(spaceId: string): Promise<void> {
    for (const key of [...this.open.keys()]) {
      if (key.startsWith(`${spaceId}:`)) await this.close(spaceId, Number(key.split(":")[1]));
    }
  }
}
