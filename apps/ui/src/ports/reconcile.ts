import type { portTools } from "@turnpanel/api";
import { forwardId, type LocalForward, sameLan } from "./desktop-forwards";

type PortForward = portTools.PortForward;

export type Step =
  /** Listen for one of this device's forwards. */
  | { do: "open"; forward: PortForward }
  /** Take over a forward no device runs yet (an agent's, once allowed), then listen. */
  | { do: "claim"; forward: PortForward }
  /** A forward this device ran in an earlier run of the app, not kept: it ended when the app closed. */
  | { do: "drop"; forward: PortForward }
  /**
   * Listening here, but not where the server says: shared on the local network or taken back to this computer
   * elsewhere, or the organization turned sharing off. The listener moves; the forward stays.
   */
  | { do: "move"; forward: PortForward }
  /** Listening here, but stopped on the server (another window, the CLI, an agent). */
  | { do: "close"; spaceId: string; port: number };

/**
 * What this device must do so what it listens on matches the person's forwards on the server. `forwards` and `open`
 * cover the same spaces. A forward is always opened here before the server hears about it, so one that is neither
 * kept nor opened during this run of the app (`openedThisRun`) is left over from an earlier one.
 */
export function plan(o: {
  device: string;
  forwards: readonly PortForward[];
  open: readonly LocalForward[];
  openedThisRun: ReadonlySet<string>;
}): Step[] {
  const steps: Step[] = [];
  const listening = new Map(o.open.map((f) => [f.id, f]));
  const wanted = new Set<string>();
  for (const f of o.forwards) {
    if (f.status !== "active" || f.host === "server") continue;
    const id = forwardId(f.spaceId, f.port);
    if (f.device === null) {
      wanted.add(id);
      if (!listening.has(id)) steps.push({ do: "claim", forward: f });
      continue;
    }
    if (f.device !== o.device) continue;
    const here = listening.get(id);
    if (here) {
      wanted.add(id);
      // A move that failed here already (the port is taken there) waits for the person to try again rather
      // than failing on every change.
      const failedHere = Boolean(f.lanError) && f.listenAddress === here.host;
      if (!here.elsewhere && !sameLan(here.host, f) && !failedHere) steps.push({ do: "move", forward: f });
      continue;
    }
    if (!f.keep && !o.openedThisRun.has(id)) {
      steps.push({ do: "drop", forward: f });
      continue;
    }
    wanted.add(id);
    steps.push({ do: "open", forward: f });
  }
  for (const f of o.open) {
    // Another window's forwards are its own business.
    if (!f.elsewhere && !wanted.has(f.id)) steps.push({ do: "close", spaceId: f.spaceId, port: f.port });
  }
  return steps;
}
