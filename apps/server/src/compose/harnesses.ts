import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findHarness } from "@turnpanel/api";
import { acpWrapperId, harnessInstallDir } from "@turnpanel/api/harnesses";
import type { CredentialBroker } from "../harnesses/accounts/broker.js";
import type { HarnessAccounts } from "../harnesses/accounts/store.js";
import type { AntigravityUsageReading } from "../harnesses/antigravity-usage.js";
import type { ClaudeUsageApi } from "../harnesses/claude-usage-api.js";
import { HarnessHealthStore } from "../harnesses/health.js";
import { adapterForInstalled } from "../harnesses/installed-adapters.js";
import type { LatestReleases } from "../harnesses/latest-releases.js";
import { HarnessModelReports } from "../harnesses/models.js";
import { PiAdapter } from "../harnesses/pi/pi-adapter.js";
import {
  type HarnessToolsDeps,
  type HarnessUpdates,
  installedHarnesses,
  registerHarnessTools,
} from "../harnesses/tools.js";
import type { HarnessAdapter, ProcessLauncher } from "../harnesses/types.js";
import { HarnessUsageReports } from "../harnesses/usage.js";
import { UsageBurn } from "../harnesses/usage-burn.js";
import type { UsageSnapshots } from "../harnesses/usage-snapshots.js";
import type { JobService } from "../jobs/job-service.js";
import type { Models } from "../models/index.js";
import type { ToolRegistry } from "../registry/registry.js";
import type { SavedAccounts } from "../saved-accounts/store.js";
import type { PersonSecrets } from "../secrets/person-secrets.js";
import type { Database } from "../storage/database.js";
import type { Layout } from "./layout.js";

const piCli = fileURLToPath(
  new URL("../../node_modules/@earendil-works/pi-coding-agent/dist/cli.js", import.meta.url),
);

/**
 * Where TurnPanel's pi extension is on the host. A build that left it out (it once shipped as a dev dependency, which
 * `pnpm deploy --prod` drops) must fail pi's own start with a reason, not every harness's: building a space's
 * adapters resolves this, and a throw here stopped Claude Code and Codex jobs too.
 */
function piExtensionOnHost(): string {
  try {
    return fileURLToPath(import.meta.resolve("@turnpanel/pi-extension"));
  } catch {
    return fileURLToPath(new URL("../../node_modules/@turnpanel/pi-extension/src/index.ts", import.meta.url));
  }
}

export interface HarnessParts {
  /** The harnesses a space can start: pi, and the ones installed in it. */
  adapters(spaceId: string): ReadonlyMap<string, HarnessAdapter>;
  /** Whether each installed harness runs; job starts report to it (harnesses.md §6, "Repair"). */
  health: HarnessHealthStore;
  /** Brings a space's harnesses to this TurnPanel's pins (harnesses.md §6, "Updates"); never throws. */
  bringCurrent: HarnessUpdates["bringCurrent"];
}

/** pi, the installed harnesses and their tools (harnesses.md). */
export function composeHarnesses(o: {
  registry: ToolRegistry;
  route: NonNullable<HarnessToolsDeps["route"]>;
  installPolicy: NonNullable<HarnessToolsDeps["installPolicy"]>;
  layout: Layout;
  models: Models;
  /** No VM (Computer, a local space): harnesses run and install on the host. */
  onHost(spaceId: string): boolean;
  /** Where the model endpoint is from the harness's side: `models.turnpanel.internal` in a VM, the internal listener on the host. */
  modelsUrl(spaceId: string): string;
  space(spaceId: string): { db: Database; jobs: JobService };
  launcher(spaceId: string): ProcessLauncher;
  linuxUser(personId: string): string;
  isSpaceAdmin(personId: string, spaceId: string): boolean;
  members(spaceId: string): string[];
  envChanged(spaceId: string): void;
  /** People's harness accounts and the broker that hands them to their processes (harnesses.md §6). */
  accounts: HarnessAccounts;
  broker: CredentialBroker;
  /** Reads Claude Code limits from Claude's usage endpoint for the Usage widget (harnesses.md §9). */
  claudeUsage?: ClaudeUsageApi;
  /** The newest npm releases, for harnesses a space installs from the latest channel (harnesses.md §6). */
  latestReleases?: LatestReleases;
  /** Reads Antigravity limits from Google's quota service with a person's kept sign-in file (harnesses.md §9). */
  antigravityUsage?(file: string | undefined): Promise<AntigravityUsageReading>;
  /** Each account's last usage reading, kept across restarts, and who to tell when a newer one lands. */
  usageSnapshots?: UsageSnapshots;
  usageFetched?(personId: string, harness: string): void;
  personSecrets?: PersonSecrets;
  savedAccounts?: SavedAccounts;
  /** Spaces on this node a person can open, best first, for the Accounts list's sign-in. */
  signInSpaces?(personId: string): { id: string; name: string }[];
  /** For API-key harnesses' status checks: the key variables a job of this person would see, as placeholders. */
  keyEnv?(spaceId: string, personId: string): Record<string, string>;
  /** Forwards a local-callback login's port to the node's loopback; only VM spaces have one. */
  loginCallbacks?: { forward(spaceId: string, port: number): Promise<{ close(): Promise<void> }> };
  /** The service user version checks run as in a VM (never root). */
  versionUser?: string;
  /** Tests and embedders replace the adapters of every space. */
  override?: (spaceId: string) => ReadonlyMap<string, HarnessAdapter>;
  log?(line: string): void;
}): HarnessParts {
  const cache = new Map<string, ReadonlyMap<string, HarnessAdapter>>();
  const modelReports = new HarnessModelReports();
  const health = new HarnessHealthStore();
  const reportModels = modelReports.report.bind(modelReports);
  const usageReports = new HarnessUsageReports();
  const usageBurn = new UsageBurn();

  const piFor = (spaceId: string): PiAdapter => {
    const onHost = o.onHost(spaceId);
    return new PiAdapter({
      // In a VM pi is in the base image next to TurnPanel's extension; on the host it is the copies the server ships.
      command: onHost ? [process.execPath, piCli] : ["pi"],
      extension: onHost ? piExtensionOnHost() : "/usr/lib/turnpanel/pi-extension/src/index.ts",
      models: o.models.piModels({ baseUrl: `${o.modelsUrl(spaceId)}/v1` }),
      sessionDir: onHost ? `${o.layout.folder(spaceId)}/.pi/sessions` : "/space/.pi/sessions",
    });
  };

  /** A VM installs under /opt/harnesses on its data disk; a space on the host has no such disk, so it gets a writable folder of its own. */
  const installDir = (spaceId: string, harness: string): string =>
    o.onHost(spaceId) ? join(o.layout.dir(spaceId), "opt", "harnesses", harness) : harnessInstallDir(harness);

  const build = (spaceId: string): ReadonlyMap<string, HarnessAdapter> => {
    const adapters = new Map<string, HarnessAdapter>();
    // One harness that can't be set up never takes the others with it.
    try {
      adapters.set("pi", piFor(spaceId));
    } catch (err) {
      o.log?.(`pi can't run in space ${spaceId}: ${(err as Error).message}`);
    }
    for (const id of installedHarnesses(o.space(spaceId).db).keys()) {
      const entry = findHarness(id);
      try {
        const adapter = entry
          ? adapterForInstalled(entry, {
              reportModels,
              ...(o.log ? { log: o.log } : {}),
              reportUsage: (user, harness, windows, generation) => {
                // A process keeps its launch credential. An old process cannot report for a new active account.
                if (!generation) return;
                usageReports.report(user, harness, windows, generation);
                const space = o.space(spaceId);
                const job = space.db
                  .all<{ id: string; owner_id: string }>(
                    "select id, owner_id from jobs where harness = ? and status in ('starting', 'running', 'waiting')",
                    [harness],
                  )
                  .find((row) => o.linuxUser(row.owner_id) === user);
                if (!job) return;
                const owner = job.owner_id;
                const account = o.accounts.get(owner, harness);
                if (generation !== account?.signedInAt) {
                  o.log?.(
                    `Ignoring ${harness} usage from inactive account generation ${generation} in space ${spaceId}`,
                  );
                  return;
                }
                // Use exactly the widget's account selection, freshness and window normalization.
                o.usageFetched?.(owner, harness);
                void o.registry
                  .call({
                    principal: {
                      caller: "job",
                      jobId: job.id,
                      personId: owner,
                      spaces: [spaceId],
                      origin: "internal",
                    },
                    tool: "harnesses.usage",
                    space: spaceId,
                    input: {},
                  })
                  .catch(() => {});
              },
              ...(o.onHost(spaceId)
                ? {
                    installDir: installDir(spaceId, id),
                    wrapperInstallDir: installDir(spaceId, acpWrapperId(id)),
                  }
                : {}),
            })
          : undefined;
        if (adapter) adapters.set(id, adapter);
      } catch (err) {
        o.log?.(`${id} can't run in space ${spaceId}: ${(err as Error).message}`);
      }
    }
    return adapters;
  };

  const updates = registerHarnessTools(o.registry, {
    route: o.route,
    installPolicy: o.installPolicy,
    db: (spaceId) => o.space(spaceId).db,
    accounts: o.accounts,
    broker: o.broker,
    ...(o.personSecrets ? { personSecrets: o.personSecrets } : {}),
    ...(o.savedAccounts ? { savedAccounts: o.savedAccounts } : {}),
    ...(o.signInSpaces ? { signInSpaces: o.signInSpaces } : {}),
    launcher: o.launcher,
    linuxUser: o.linuxUser,
    home: o.layout.home,
    envFilePath: o.layout.envFilePath,
    members: o.members,
    isSpaceAdmin: o.isSpaceAdmin,
    installedChanged: (spaceId) => {
      cache.delete(spaceId);
    },
    envChanged: o.envChanged,
    installDir,
    modelReports,
    usageReports,
    usageBurn,
    usageChanged: (spaceId, personId, harness, key, windows) =>
      o.space(spaceId).jobs.warnUsage(personId, harness, key, windows),
    signedIn: (spaceId, personId, harness) => o.space(spaceId).jobs.harnessSignedIn(personId, harness),
    runningSubagents: (spaceId, jobId) => o.space(spaceId).jobs.runningSubagents(jobId),
    runningProcesses: (spaceId, harness) => o.space(spaceId).jobs.runningProcesses(harness),
    alwaysAllowed: (spaceId) => o.space(spaceId).jobs.alwaysAllowed(),
    health,
    ...(o.loginCallbacks ? { loginCallbacks: o.loginCallbacks } : {}),
    ...(o.keyEnv ? { keyEnv: o.keyEnv } : {}),
    ...(o.versionUser ? { versionUser: o.versionUser } : {}),
    ...(o.claudeUsage ? { claudeUsage: o.claudeUsage } : {}),
    ...(o.latestReleases ? { latestReleases: o.latestReleases } : {}),
    ...(o.antigravityUsage ? { antigravityUsage: o.antigravityUsage } : {}),
    ...(o.usageSnapshots ? { usageSnapshots: o.usageSnapshots } : {}),
    ...(o.usageFetched ? { usageFetched: o.usageFetched } : {}),
    ...(o.log ? { log: o.log } : {}),
  });

  return {
    health,
    bringCurrent: updates.bringCurrent,
    adapters: (spaceId) => {
      if (o.override) return o.override(spaceId);
      let adapters = cache.get(spaceId);
      if (!adapters) {
        adapters = build(spaceId);
        cache.set(spaceId, adapters);
      }
      return adapters;
    },
  };
}
