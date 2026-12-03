import { Worker } from "node:worker_threads";
import { ApiError } from "@turnpanel/api";

/** A caller's regexp never runs on the server's event loop, even for pathological patterns. */
export function matchPattern(text: string, pattern: string): Promise<boolean> {
  try {
    new RegExp(pattern, "u");
  } catch {
    throw new ApiError("invalid_input", "waitFor isn't a valid regular expression.");
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads'); parentPort.postMessage(new RegExp(workerData.pattern, 'u').test(workerData.text));`,
      {
        eval: true,
        workerData: { text: text.slice(-32768), pattern },
        resourceLimits: { maxOldGenerationSizeMb: 16 },
      },
    );
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new ApiError("invalid_input", "waitFor took too long. Use a simpler pattern or literal text."));
    }, 250);
    worker.once("message", (matched: boolean) => {
      clearTimeout(timer);
      void worker.terminate();
      resolve(matched);
    });
    worker.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}
