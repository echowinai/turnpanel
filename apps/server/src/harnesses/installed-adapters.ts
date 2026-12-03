import { acpWrapperId, type HarnessCatalogueEntry, harnessInstallDir } from "@turnpanel/api/harnesses";
import { pathFlavour } from "../agent/guidance.js";
import { AcpAdapter } from "./acp/acp-adapter.js";
import type { HarnessAdapter, ModelReporter, UsageReporter } from "./types.js";

/**
 * Where an installed harness's executable is: as the space's VM sees it (`/opt/harnesses/<id>/...`), or, with an
 * `installDir` on a Windows computer (the Super Space), joined with that system's own separators.
 */
export function harnessBinary(entry: HarnessCatalogueEntry, installDir?: string): string {
  const dir = installDir ?? harnessInstallDir(entry.id);
  const flavour = pathFlavour(dir);
  switch (entry.install.kind) {
    case "npm":
      return flavour.join(dir, "node_modules", ".bin", entry.install.bin);
    case "vendor_script":
      return flavour.join(dir, entry.install.bin);
    case "builtin":
      return entry.id;
  }
}

export interface InstalledAdapterOptions {
  /** Reads an attached file as the job's user, for images and a project's `CLAUDE.md`. */
  readFile?(path: string): Promise<Uint8Array>;
  killAfterMs?: number;
  /** Where the harness is installed, when not the VM's `/opt/harnesses/<id>` (the Super Space). */
  installDir?: string;
  /** Where that ACP package is installed, when not the VM's `/opt/harnesses/<id>-acp`. */
  wrapperInstallDir?: string;
  /** Where adapters hand the models a running harness reports, for `harnesses.models`. */
  reportModels?: ModelReporter;
  /** Where Claude Code jobs hand the allowances they report, for `harnesses.usage`. */
  reportUsage?: UsageReporter;
  log?(line: string): void;
}

/**
 * The adapter for a harness installed in a space, from its catalogue entry. pi isn't made here: it
 * is built into the base image and needs the model manager's endpoints (`PiAdapter`).
 */
export function adapterForInstalled(
  entry: HarnessCatalogueEntry,
  options: InstalledAdapterOptions = {},
): HarnessAdapter | undefined {
  const command = [harnessBinary(entry, options.installDir)];
  const shared = {
    ...(options.readFile ? { readFile: options.readFile } : {}),
    ...(options.killAfterMs ? { killAfterMs: options.killAfterMs } : {}),
    ...(options.reportModels ? { reportModels: options.reportModels } : {}),
  };
  if (entry.adapter === "pi" || !entry.acp) return undefined;
  // Every installed harness speaks ACP: its own command (`opencode acp`), or an ACP package of its own that runs it
  // (Claude Code's claude-agent-acp, Codex's codex-acp), installed next to it.
  const wrapper = entry.acp.wrapper;
  const dir = options.wrapperInstallDir ?? harnessInstallDir(acpWrapperId(entry.id));
  return new AcpAdapter({
    entry,
    ...(wrapper
      ? {
          command: [pathFlavour(dir).join(dir, "node_modules", ".bin", wrapper.bin)],
          harnessExecutable: command[0] ?? "",
        }
      : { command }),
    ...shared,
    ...(options.log ? { log: options.log } : {}),
    ...(options.reportUsage ? { reportUsage: options.reportUsage } : {}),
  });
}
