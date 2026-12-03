#!/usr/bin/env node
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { applyOfficialBuild, ConfigError, loadHostEnvironment, loadServerConfig } from "@turnpanel/config";
import {
  applyStagedRestore,
  removeOrSetAside,
  restoreEverything,
  targetFile,
} from "./backups/setup-restore.js";
import { setupResticFactory } from "./backups/store-impl.js";
import { restoreBackup } from "./cluster/backup.js";
import { resticSpawner } from "./compose/backups.js";
import { applyMoveCleanup } from "./move/source.js";
import { loadNodeSecretKey } from "./secrets/node-key.js";
import { runProgram } from "./secrets/run-program.js";
import { startServer } from "./server.js";

/**
 * `turnpanel-server restore <file> [--passphrase <words>]`: puts a backup of a whole data folder into an
 * empty one, before the server starts (cluster.md section 6). It runs as the account that will run the
 * server, with the same configuration, and refuses a folder that already holds anything.
 *
 * `turnpanel-server restore --target <file.json> --snapshot <id|latest>` does the same from a restore point in an
 * S3-compatible repository (backups.md section 7.4); `turnpanel backup restore --target` runs it.
 */
async function restore(args: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    options: {
      passphrase: { type: "string" },
      target: { type: "string" },
      snapshot: { type: "string" },
      organization: { type: "string" },
    },
    allowPositionals: true,
  });
  if (values.target)
    return restoreFromRepository(values.target, values.snapshot ?? "latest", values.organization);
  const file = positionals[0];
  if (!file) {
    console.error(
      "Say which backup to restore: turnpanel-server restore <file> [--passphrase <words>], or restore --target <file.json> --snapshot <id|latest>",
    );
    return 2;
  }
  const config = loadServerConfig();
  const dataDir = config.values.dataDir as string;
  if (existsSync(dataDir) && readdirSync(dataDir).length > 0) {
    console.error(
      `${dataDir} isn't empty, and a restore never overwrites an organization. Point TURNPANEL_DATA_DIR at an empty folder, or move this one aside.`,
    );
    return 1;
  }
  const { key } = await loadNodeSecretKey({
    keyFile: config.values.secretKeyFile,
    credentialsDir: config.credentialsDirectory,
    dataDir,
    platform: process.platform,
    run: runProgram,
  });
  const result = await restoreBackup({
    file: resolve(file),
    dataDir,
    nodeSecretKey: key,
    ...(values.passphrase ? { passphrase: values.passphrase } : {}),
  });
  console.log(
    `Restored ${result.spaces.length} space${result.spaces.length === 1 ? "" : "s"} into ${dataDir}. Start TurnPanel to use it.`,
  );
  return 0;
}

/** `restore --target <file.json>`: the file is the target (endpoint, bucket, prefix, keys) and the recovery key or password. */
async function restoreFromRepository(
  file: string,
  snapshot: string,
  organization: string | undefined,
): Promise<number> {
  const parsed = targetFile.safeParse(JSON.parse(readFileSync(resolve(file), "utf8")));
  if (!parsed.success || !(parsed.data.recoveryKey || parsed.data.password)) {
    console.error(
      `${file} isn't a backup target: it needs endpoint, bucket, accessKeyId, secretAccessKey, and recoveryKey or password (prefix, region and pathStyle as the target has them).`,
    );
    return 2;
  }
  const config = loadServerConfig();
  const dataDir = config.values.dataDir as string;
  if (existsSync(dataDir) && readdirSync(dataDir).length > 0) {
    console.error(
      `${dataDir} isn't empty, and a restore never overwrites an organization. Point TURNPANEL_DATA_DIR at an empty folder, or move this one aside.`,
    );
    return 1;
  }
  const { key } = await loadNodeSecretKey({
    keyFile: config.values.secretKeyFile,
    credentialsDir: config.credentialsDirectory,
    dataDir,
    platform: process.platform,
    run: runProgram,
  });
  const { recoveryKey, password, organizationId, ...target } = parsed.data;
  // The data folder must stay empty until the restore fills it, so restic's password files and cache wait in a
  // private temp folder.
  const scratch = mkdtempSync(join(tmpdir(), "turnpanel-restore-"));
  const result = await restoreEverything(
    {
      restic: setupResticFactory({
        runner: resticSpawner(config),
        baseEnv: loadHostEnvironment(),
        runDir: join(scratch, "run"),
        cacheDir: join(scratch, "cache"),
      }),
      fetch: (url, init) => fetch(url, init),
      runDir: join(scratch, "run"),
    },
    {
      target,
      secret: { ...(recoveryKey ? { recoveryKey } : {}), ...(password ? { password } : {}) },
      ...((organization ?? organizationId) ? { organizationId: organization ?? organizationId } : {}),
      snapshot,
      into: dataDir,
      nodeSecretKey: key,
      progress: (step) => console.log(`[restore] ${step}`),
    },
  ).finally(() => rmSync(scratch, { recursive: true, force: true }));
  console.log(
    `Restored the backup of ${result.at} (${result.spaces.length} space${result.spaces.length === 1 ? "" : "s"}) into ${dataDir}. Start TurnPanel to use it; jobs and automations stay paused until you start them.`,
  );
  return 0;
}

/** Said before exiting with 75 to put a staged setup restore in place (backups.md section 7.4). */
const RESTART_LINE = "[restart] Restarting to put the restored backup in place";

/** The turnpanel-server entry point: configuration, start, and a clean stop on SIGTERM or SIGINT. */
async function main(): Promise<void> {
  if (process.argv[2] === "restore") {
    try {
      process.exitCode = await restore(process.argv.slice(3));
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
    return;
  }
  console.log("[startup] Loading server configuration (1/3)");
  let config: ReturnType<typeof loadServerConfig>;
  try {
    config = loadServerConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`TurnPanel can't start: ${err.message}`);
      process.exitCode = 2;
      return;
    }
    throw err;
  }

  // A finished move's old organization, deleted on its owner's word (migration.md section 7.3).
  const cleaned = applyMoveCleanup(config.values.dataDir as string, removeOrSetAside);
  if (cleaned)
    console.log(`[startup] Deleted the organization moved away by ${cleaned}; this machine starts fresh`);

  // A "Restore from a backup" setup finished is put in place before anything opens the data folder (backups.md 7.4).
  const staged = applyStagedRestore(config.values.dataDir as string);
  if (staged) console.log(`[startup] Restored the backup of ${staged.at} in place of the new organization`);

  // An official build names the add-on's manifest and the signing keys; this must come before anything reads the endpoints.
  await applyOfficialBuild();

  console.log("[startup] Opening the organization and its OS secret key (2/3)");
  const server = await startServer({
    config,
    hostEnv: loadHostEnvironment(),
    uiDir: fileURLToPath(new URL("../../ui/dist", import.meta.url)),
  });

  console.log("[startup] Server is ready (3/3)");
  const link = server.setupLink();
  // The link is for the person at the terminal, so it is printed rather than logged: logs are kept on disk.
  if (link)
    process.stdout.write(
      `No owner yet. Open this link to set up the organization (valid 24 hours):\n  ${link}\n`,
    );
  else if (server.needsOwner())
    // No direct listener and no public address yet: the machine's own address would answer nothing.
    process.stdout.write(
      "No owner yet. Run `turnpanel setup` on this machine, or `turnpanel setup-link` once the organization has a public address.\n",
    );

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    server.log(`TurnPanel stopping (${signal})`);
    await server.stop();
    // A setup restore is put in place at the next start: exit as a failure so the service manager starts it again.
    // The line is what `pnpm dev` (scripts/dev.mjs), whose watcher doesn't restart on an exit, waits for.
    if (server.restartRequested()) console.log(RESTART_LINE);
    process.exit(server.restartRequested() ? 75 : 0);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
}

void main();
