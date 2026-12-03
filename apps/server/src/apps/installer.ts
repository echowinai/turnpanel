import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApiError } from "@turnpanel/api";
import { shareInSpace } from "../spaces/shared-files.js";

/**
 * Installs an app's npm dependencies into its folder (apps.md §4). The server does it, never the app or the
 * building agent: install scripts are off, so no package gets to run code on the host.
 */
export interface DependencyInstaller {
  install(projectDir: string, dependencies: Record<string, string>): Promise<void>;
}

/** What was last installed, so an unchanged dependency list skips the network. */
const MARKER = ".turnpanel-deps";

function fingerprint(dependencies: Record<string, string>): string {
  const sorted = Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

export interface PnpmInstallerOptions {
  /** The registry to install from, or why there is none (air-gapped, or switched off). Comes from the config module. */
  registry(): { url: string } | { off: string };
  /** Runs pnpm; tests replace it. */
  run?(args: string[], cwd: string): Promise<{ code: number; output: string }>;
  timeoutMs?: number;
}

function runPnpm(timeoutMs: number) {
  return (args: string[], cwd: string) =>
    new Promise<{ code: number; output: string }>((resolve, reject) => {
      // The child inherits the server's environment; what must differ is set by flags and the project's .npmrc.
      const child = spawn("pnpm", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", (d: Buffer) => {
        output += d.toString();
      });
      child.stderr.on("data", (d: Buffer) => {
        output += d.toString();
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 1, output: output.slice(-4000) });
      });
    });
}

export function createPnpmInstaller(options: PnpmInstallerOptions): DependencyInstaller {
  const run = options.run ?? runPnpm(options.timeoutMs ?? 5 * 60_000);
  return {
    async install(projectDir, dependencies) {
      if (Object.keys(dependencies).length === 0) return;
      const marker = join(projectDir, MARKER);
      const wanted = fingerprint(dependencies);
      if (
        existsSync(marker) &&
        readFileSync(marker, "utf8") === wanted &&
        existsSync(join(projectDir, "node_modules"))
      )
        return;
      const registry = options.registry();
      if ("off" in registry) {
        throw new ApiError(
          "unavailable_in_air_gap",
          "This app needs npm packages, and installing them needs the internet, which is off here. Bundle the code into the app's folder instead.",
        );
      }
      // The server writes package.json from the manifest, so what is installed is exactly what the manifest says.
      // node_modules is left as pnpm makes it: its files are hard links into pnpm's store, which a chmod would change.
      const packageJson = join(projectDir, "package.json");
      writeFileSync(
        packageJson,
        `${JSON.stringify({ name: "turnpanel-app", private: true, dependencies }, null, 2)}\n`,
      );
      shareInSpace(packageJson);
      const npmrc = join(projectDir, ".npmrc");
      writeFileSync(npmrc, `ignore-scripts=true\nregistry=${registry.url}\n`);
      shareInSpace(npmrc);
      const result = await run(
        [
          "install",
          "--ignore-scripts",
          "--no-frozen-lockfile",
          "--prefer-offline",
          "--registry",
          registry.url,
        ],
        projectDir,
      ).catch((error: Error) => ({ code: 1, output: error.message }));
      if (result.code !== 0) {
        throw new ApiError(
          "invalid_input",
          `Installing the app's packages failed. Check the names and versions in manifest.json dependencies.\n${result.output.trim()}`,
        );
      }
      writeFileSync(marker, wanted);
      shareInSpace(marker);
    },
  };
}
