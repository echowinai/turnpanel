import { spawn } from "node:child_process";

/**
 * Opens a file or folder with this computer's own app for it (Finder and the default app on a Mac, the desktop's
 * handler on Linux, Explorer's on Windows), without waiting for that app.
 */
export function openOnThisComputer(
  path: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const [cmd, args] =
    platform === "darwin"
      ? ["open", [path]]
      : platform === "win32"
        ? ["cmd", ["/c", "start", "", path]]
        : ["xdg-open", [path]];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args as string[], { detached: true, stdio: "ignore" });
    child.once("error", (err) => reject(err));
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
