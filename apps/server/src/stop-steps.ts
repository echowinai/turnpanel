import { withTimeout } from "./harnesses/streams.js";

/** One part of the server to stop, named for the log. */
export type StopStep = readonly [name: string, run: () => unknown];

/**
 * Runs the server's stop steps in order. A step that fails, or doesn't finish within `stepMs`, is logged by name and
 * left behind, so one stuck part can't hold the others (closing the databases, letting go of the VMs) until the
 * service manager kills the server outright: 30 seconds in turnpanel.service. Seen on a TurnPanel Server 2026-11-12:
 * two updates in a row stopped that way, and the start after one of them hung.
 */
export async function runStopSteps(
  steps: readonly StopStep[],
  log: (line: string) => void,
  stepMs = 5_000,
): Promise<void> {
  for (const [name, run] of steps) {
    const started = Date.now();
    try {
      await withTimeout(Promise.resolve().then(run), stepMs, `didn't finish in ${stepMs / 1000} seconds`);
    } catch (e) {
      log(`Stopping: ${name} ${(e as Error).message || String(e)}; going on without it.`);
      continue;
    }
    const took = Date.now() - started;
    if (took >= 1_000) log(`Stopping: ${name} took ${(took / 1000).toFixed(1)} seconds.`);
  }
}
