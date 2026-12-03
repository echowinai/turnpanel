import { realpathSync } from "node:fs";

/**
 * The folder to hand to `fs.watch`. On Windows a folder named by its short form (C:\Users\RUNNER~1\...) is
 * reported by its long form in events, and libuv aborts the whole process when the two differ; the real path,
 * in the system's own spelling, always matches. Elsewhere the path is returned as it came.
 */
export function watchPath(path: string): string {
  if (process.platform !== "win32") return path;
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}
