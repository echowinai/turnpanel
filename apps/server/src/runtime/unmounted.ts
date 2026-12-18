import { readFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
/** Container mounts live in a private namespace. Refuse any mount the host still sees in the tree. */
export async function assertUnmounted(dir: string): Promise<void> {
  if (process.platform !== "linux") return;
  const root = await realpath(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!root) return;
  for (const entry of readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
    const path = entry
      .split(" ")[4]
      ?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
    if (path === root || path?.startsWith(`${root}/`)) {
      throw Object.assign(new Error(`A filesystem is still mounted at ${path}.`), { code: "EBUSY", path });
    }
  }
}
