import type { portTools } from "@turnpanel/api";
import type { ApiClient } from "../api/client";
import {
  type DesktopForwards,
  forwardId,
  type LanChoice,
  type LocalForward,
  lanOf,
} from "./desktop-forwards";
import { plan } from "./reconcile";

type PortForward = portTools.PortForward;

/** Forwards being set up right now: opened here, not on the server yet, so a reconcile must not close them. */
const busy = new Set<string>();

interface Ctx {
  api: Pick<ApiClient, "callTool">;
  fw: DesktopForwards;
  device: string;
}

/** Listens here first, then records the forward with the port it got (reconcile.ts relies on that order). */
export async function forwardHere(
  c: Ctx,
  spaceId: string,
  input: {
    port: number;
    localPort?: number | undefined;
    keep?: boolean;
    allowLan?: boolean;
    bindAddress?: string | null;
  },
): Promise<LocalForward> {
  const id = forwardId(spaceId, input.port);
  busy.add(id);
  try {
    const local = await c.fw.open(spaceId, input.port, {
      localPort: input.localPort ?? null,
      allowLan: input.allowLan === true,
      bindAddress: input.bindAddress ?? null,
    });
    try {
      await c.api.callTool(
        "ports.forward",
        {
          port: input.port,
          device: c.device,
          boundPort: local.localPort,
          listenAddress: local.host,
          ...(input.localPort ? { localPort: input.localPort } : {}),
          ...(input.keep !== undefined ? { keep: input.keep } : {}),
          ...(input.allowLan !== undefined ? { allowLan: input.allowLan } : {}),
          ...(input.allowLan && input.bindAddress ? { bindAddress: input.bindAddress } : {}),
        },
        { space: spaceId },
      );
    } catch (error) {
      if (!local.elsewhere) await c.fw.close(spaceId, input.port).catch(() => undefined);
      throw error;
    }
    return local;
  } finally {
    busy.delete(id);
  }
}

/** What `ports.forward` gets to record where a forward listens. */
const lanInput = (to: LanChoice) =>
  to.allowLan ? { allowLan: true, bindAddress: to.bindAddress ?? null } : { allowLan: false };

const words = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Shares a forward running here on the local network, or takes it back to this computer only (vm-networking.md
 * section 5a): moves the listener first, keeping the forward and its connections, then records it with where it
 * listens. When the listener can't move (the port is taken there), the server learns why, so every surface shows
 * it failed rather than shared; when the server refuses (the organization turned sharing off), the listener goes
 * back where it was.
 */
export async function shareHere(c: Ctx, spaceId: string, port: number, to: LanChoice): Promise<LocalForward> {
  const id = forwardId(spaceId, port);
  const before = c.fw.get(spaceId, port);
  if (!before || before.elsewhere)
    throw new Error(`Port ${port} runs in another window or device. Change it there.`);
  busy.add(id);
  try {
    let local: LocalForward;
    try {
      local = await c.fw.rebind(spaceId, port, to);
    } catch (error) {
      await c.api
        .callTool(
          "ports.forward",
          { port, device: c.device, listenAddress: before.host, lanError: words(error) },
          { space: spaceId },
        )
        .catch(() => undefined);
      throw error;
    }
    try {
      await c.api.callTool(
        "ports.forward",
        {
          port,
          device: c.device,
          boundPort: local.localPort,
          listenAddress: local.host,
          lanError: null,
          ...lanInput(to),
        },
        { space: spaceId },
      );
    } catch (error) {
      await c.fw.rebind(spaceId, port, lanOf(before.host)).catch(() => undefined);
      throw error;
    }
    return local;
  } finally {
    busy.delete(id);
  }
}

/**
 * Answers an agent's request to share a forward on the local network. Approving a forward that runs here moves
 * its listener at once (`shareHere`, where the agent asked); anywhere else the server records the answer and the
 * device running it follows when it next reconciles.
 */
export async function answerShareHere(
  c: Pick<Ctx, "api"> & Partial<Ctx>,
  spaceId: string,
  forward: PortForward,
  allow: boolean,
): Promise<void> {
  const here = c.fw && c.device ? c.fw.get(spaceId, forward.port) : undefined;
  if (allow && here && !here.elsewhere && c.fw && c.device) {
    await shareHere(c as Ctx, spaceId, forward.port, {
      allowLan: true,
      bindAddress: forward.lanRequest?.bindAddress ?? null,
    });
    return;
  }
  await c.api.callTool("ports.confirm", { port: forward.port, allow, share: true }, { space: spaceId });
}

/** Says yes to an agent's request and runs it on this computer. */
export async function allowHere(c: Ctx, spaceId: string, port: number): Promise<LocalForward> {
  const id = forwardId(spaceId, port);
  busy.add(id);
  try {
    const local = await c.fw.open(spaceId, port);
    try {
      await c.api.callTool("ports.confirm", { port, allow: true, device: c.device }, { space: spaceId });
      await c.api.callTool(
        "ports.forward",
        { port, device: c.device, boundPort: local.localPort, listenAddress: local.host },
        { space: spaceId },
      );
    } catch (error) {
      if (!local.elsewhere) await c.fw.close(spaceId, port).catch(() => undefined);
      throw error;
    }
    return local;
  } finally {
    busy.delete(id);
  }
}

/**
 * Brings this device in line with the person's forwards in `spaceIds` (all of them when left out): opens its own
 * and unclaimed ones, drops what an earlier run of the app left, closes what was stopped elsewhere. One failure
 * doesn't stop the rest; the failures come back for the caller to show.
 */
export async function reconcile(
  c: Ctx,
  forwards: readonly PortForward[],
  spaceIds?: readonly string[],
): Promise<{ port: number; spaceId: string; error: unknown }[]> {
  const inScope = (spaceId: string) => !spaceIds || spaceIds.includes(spaceId);
  const open = c.fw.list().filter((f) => inScope(f.spaceId) && !busy.has(f.id));
  const ids = forwards.map((f) => forwardId(f.spaceId, f.port));
  const openedThisRun = await c.fw.openedThisRun(ids);
  const failures: { port: number; spaceId: string; error: unknown }[] = [];
  for (const step of plan({ device: c.device, forwards, open, openedThisRun })) {
    const spaceId = step.do === "close" ? step.spaceId : step.forward.spaceId;
    const port = step.do === "close" ? step.port : step.forward.port;
    if (busy.has(forwardId(spaceId, port))) continue;
    try {
      if (step.do === "close") await c.fw.close(spaceId, port);
      else if (step.do === "drop")
        await c.api.callTool("ports.stop", { port, device: c.device }, { space: spaceId });
      else if (step.do === "move") {
        // Shared or taken back elsewhere (another window, the person approving an agent's request, the
        // organization turning sharing off): follow it and say where it listens now. When the port is taken where
        // it should go, the listener stays put and the server learns why; the person's choice stays as it is, so
        // they can try again or take it back, and nothing reads as shared that isn't.
        const f = step.forward;
        let moved: LocalForward;
        try {
          moved = await c.fw.rebind(spaceId, port, { allowLan: f.allowLan, bindAddress: f.bindAddress });
        } catch (error) {
          const here = c.fw.get(spaceId, port);
          if (here)
            await c.api
              .callTool(
                "ports.forward",
                { port, device: c.device, listenAddress: here.host, lanError: words(error) },
                { space: spaceId },
              )
              .catch(() => undefined);
          throw error;
        }
        await c.api.callTool(
          "ports.forward",
          { port, device: c.device, listenAddress: moved.host, lanError: null },
          { space: spaceId },
        );
      } else {
        const f = step.forward;
        const local = await c.fw.open(spaceId, port, {
          localPort: f.localPort,
          allowLan: f.allowLan,
          bindAddress: f.bindAddress,
        });
        if (step.do === "claim" || f.boundPort !== local.localPort || f.listenAddress !== local.host)
          await c.api.callTool(
            "ports.forward",
            { port, device: c.device, boundPort: local.localPort, listenAddress: local.host },
            { space: spaceId },
          );
      }
    } catch (error) {
      failures.push({ port, spaceId, error });
    }
  }
  return failures;
}
