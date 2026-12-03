import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/** Where `go` might be when it is not on PATH (Homebrew, the official installer). */
const GO_CANDIDATES = ["go", "/opt/homebrew/bin/go", "/usr/local/go/bin/go", "/usr/local/bin/go"];

export function findGo(): string | null {
  for (const candidate of GO_CANDIDATES) {
    if (candidate.startsWith("/") && !existsSync(candidate)) continue;
    if (spawnSync(candidate, ["version"], { stdio: "ignore" }).status === 0) return candidate;
  }
  return null;
}

const built = new Map<string, string>();

/**
 * Builds tp-guest for this machine into `outDir` and returns the binary's path. For tests. The build blocks the
 * process (a running Raft node in it misses its heartbeats and loses its primary), so it runs once per test file:
 * later calls return the first binary. Call it before starting anything that keeps time.
 */
export function buildGuestBinary(go: string, outDir: string): string {
  const done = built.get(go);
  if (done && existsSync(done)) return done;
  const moduleDir = resolve(import.meta.dirname, "../../../guest-agent");
  const out = join(outDir, process.platform === "win32" ? "tp-guest.exe" : "tp-guest");
  execFileSync(go, ["build", "-o", out, "./cmd/tp-guest"], { cwd: moduleDir, stdio: "pipe" });
  built.set(go, out);
  return out;
}
