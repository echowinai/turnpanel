import { Worker } from "node:worker_threads";
import type { Recovery } from "./recovery.js";
import type { Task } from "./scan-worker.js";
import { SmallScans, smallSnapshot } from "./small-scans.js";
import type { VerifyOptions, verifyLog } from "./verify.js";

// Vitest imports source modules while workers always run the shipped ESM graph.
const entry = new URL(
  import.meta.url.endsWith(".ts") ? "../../dist/audit/scan-worker.js" : "./scan-worker.js",
  import.meta.url,
);

const small = new SmallScans(() => new Worker(entry, { workerData: null, execArgv: [] }));

export function verifySnapshot(
  verify: VerifyOptions,
  signal: AbortSignal,
  deadline: number,
  progress: (events: number) => void,
) {
  if (smallSnapshot(verify)) return small.run(verify, signal, deadline, progress);
  return scan({ verify }, signal, deadline - performance.now(), progress);
}

type Reply<T extends Task> = T extends { recover: unknown }
  ? Recovery
  : T extends { repair: unknown }
    ? true
    : ReturnType<typeof verifyLog>;
export function scan<T extends Task>(
  task: T,
  signal: AbortSignal,
  timeout: number,
  progress?: (events: number) => void,
) {
  return new Promise<Reply<T>>((resolve, reject) => {
    signal.throwIfAborted();
    if (timeout <= 0) throw new Error("Audit deadline expired");
    const worker = new Worker(entry, { workerData: task, execArgv: [] });
    let result: Reply<T> | undefined;
    let error: Error | undefined;
    const stop = () => {
      error = new Error("Audit scan cancelled or timed out");
      void worker.terminate();
    };
    const timer = setTimeout(stop, timeout);
    signal.addEventListener("abort", stop, { once: true });
    worker.on("message", (msg) => {
      if (msg.result) result = msg.result;
      else progress?.(msg.events);
    });
    worker.on("error", (e) => {
      error = e;
    });
    worker.once("exit", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (error || code !== 0 || !result) reject(error ?? new Error("Audit worker stopped without a result"));
      else resolve(result);
    });
  });
}
