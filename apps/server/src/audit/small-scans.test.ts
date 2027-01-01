import { generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import { type Request, SmallScans, smallSnapshot } from "./small-scans.js";
import type { VerifyOptions } from "./verify.js";

const key = generateKeyPairSync("ed25519").publicKey;
const options: VerifyOptions = {
  dir: "unused",
  nodeId: "node_test",
  joinRecordHash: "0".repeat(64),
  publicKey: key,
  files: [],
  anchors: [],
  head: { seq: 0, hash: "0".repeat(64), open: undefined },
};
const result = { ok: true, events: 0, seals: 0, firstBreak: null };

// Hold individual replies to exercise cancellation and ordering without timing
// assumptions about the filesystem or a worker's startup on a busy runner.
class ControlledWorker extends EventEmitter {
  requests: Request[] = [];
  ref() {}
  unref() {}
  terminate = vi.fn(async () => 0);
  postMessage(request: Request) {
    this.requests.push(request);
  }
}
function setup() {
  vi.useFakeTimers();
  const workers: ControlledWorker[] = [];
  const pool = new SmallScans(() => {
    const worker = new ControlledWorker();
    workers.push(worker);
    return worker as unknown as Worker;
  });
  function submit(timeout = 1000) {
    const controller = new AbortController();
    const progress = vi.fn();
    const promise = pool.run(options, controller.signal, performance.now() + timeout, progress);
    return { controller, progress, promise };
  }
  return { workers, submit };
}
afterEach(() => vi.useRealTimers());

it("uses a fresh request identity, ignores stale progress and results, then retires idle workers", async () => {
  const { workers, submit } = setup();
  const a = submit(),
    b = submit();
  const worker = workers.at(0);
  if (!worker) throw new Error("missing worker");
  expect(worker.requests).toHaveLength(1);
  worker.emit("message", { id: 1, result });
  await expect(a.promise).resolves.toEqual(result);
  expect(worker.requests).toHaveLength(2);
  worker.emit("message", { id: 1, events: 120 });
  worker.emit("message", { id: 1, result });
  worker.emit("message", { id: 1, failed: true });
  worker.emit("message", { id: 2, events: 7 });
  expect(b.progress.mock.calls).toEqual([[7]]);
  worker.emit("message", { id: 2, result: { ...result, events: 7 } });
  expect((await b.promise).events).toBe(7);
  await vi.advanceTimersByTimeAsync(151);
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it("counts queue wait against the deadline and removes a cancelled waiter", async () => {
  const { workers, submit } = setup();
  const running = submit(),
    cancelled = submit(),
    short = submit(10),
    next = submit();
  cancelled.controller.abort();
  await expect(cancelled.promise).rejects.toThrow();
  const timed = expect(short.promise).rejects.toThrow(/timed out/);
  await vi.advanceTimersByTimeAsync(11);
  await timed;
  const worker = workers[0];
  worker?.emit("message", { id: 1, result });
  await running.promise;
  expect(worker?.requests.map((r) => r.id)).toEqual([1, 4]);
  worker?.emit("message", { id: 4, result });
  await next.promise;
});

it.each(["abort", "exit", "error", "timeout"])(
  "replaces a worker after %s without affecting another log",
  async (reason) => {
    const { workers, submit } = setup();
    const running = submit(30),
      next = submit();
    const first = workers[0];
    const failed = expect(running.promise).rejects.toThrow();
    if (reason === "abort") running.controller.abort();
    else if (reason === "timeout") await vi.advanceTimersByTimeAsync(31);
    else first?.emit(reason, new Error("failed"));
    await failed;
    await vi.advanceTimersByTimeAsync(0);
    expect(workers).toHaveLength(2);
    first?.emit("exit", 1);
    first?.emit("message", { id: 2, failed: true });
    workers[1]?.emit("message", { id: 2, result });
    await expect(next.promise).resolves.toEqual(result);
  },
);

it("refuses overflow and frees queue capacity on cancellation", async () => {
  const { submit } = setup();
  const batch = Array.from({ length: 33 }, () => submit());
  await expect(submit().promise).rejects.toThrow(/queue full/);
  const done = Promise.allSettled(batch.map((item) => item.promise));
  batch.at(-1)?.controller.abort();
  const another = submit();
  another.controller.abort();
  await expect(another.promise).rejects.toThrow(/interrupted/);
  for (const item of batch) item.controller.abort();
  expect((await done).every((r) => r.status === "rejected")).toBe(true);
});

it("keeps larger histories and many segments out of the shared queue", () => {
  const file = { name: "000001", data: "d", seal: "", size: 256 * 1024 };
  expect(smallSnapshot({ ...options, files: [file] })).toBe(true);
  expect(smallSnapshot({ ...options, files: [{ ...file, size: file.size + 1 }] })).toBe(false);
  expect(smallSnapshot({ ...options, files: Array(17).fill({ ...file, size: 1 }) })).toBe(false);
});

it("exits after idle time and releases the actual compiled worker", async () => {
  const exited = Promise.withResolvers<number>();
  const pool = new SmallScans(() => {
    const worker = new Worker(new URL("../../dist/audit/scan-worker.js", import.meta.url), {
      workerData: null,
      execArgv: [],
    });
    worker.once("exit", exited.resolve);
    return worker;
  });
  const request = () => pool.run(options, new AbortController().signal, performance.now() + 4000, () => {});
  expect((await request()).ok).toBe(true);
  expect((await request()).ok).toBe(true);
  await exited.promise;
});
