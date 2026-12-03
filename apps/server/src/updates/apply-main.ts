#!/usr/bin/env node
// Installs a server update (distribution.md §4.2). Two ways in:
//
//   apply-main.js --system
//     run as root by turnpanel-update.service when the server leaves <data>/update/request.json (turnpanel-update.path).
//     The channel and version come from the request; where to download from comes only from this official build.
//   apply-main.js --user --data <dir> --channel <name> --version <v> --base <url> --current <v>
//     started by the server itself on a per-user install, as the same user, so nothing crosses a privilege boundary.
import { stat } from "node:fs/promises";
import { applyOfficialBuild, endpoint, loadServerConfig } from "@turnpanel/config";
import { serverVersion } from "../version.js";
import { applyUpdate, CHANNELS, type Channel, takeRequest, writeStatus } from "./apply.js";

async function main(argv: string[]): Promise<number> {
  const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  if (argv.includes("--system")) {
    const config = loadServerConfig();
    await applyOfficialBuild();
    const dataDir = config.values.dataDir;
    if (!dataDir) {
      console.error("apply-main: no data folder (TURNPANEL_DATA_DIR) is set.");
      return 2;
    }
    const owner = await stat(dataDir).then((s) => ({ uid: s.uid, gid: s.gid }));
    let request: { channel: Channel; version: string };
    try {
      request = await takeRequest(dataDir);
    } catch (err) {
      await writeStatus(
        dataDir,
        { state: "failed", version: "", message: (err as Error).message, at: new Date().toISOString() },
        owner,
      );
      return 1;
    }
    const where = endpoint("serverUpdates", config);
    if (!("url" in where)) {
      await writeStatus(
        dataDir,
        {
          state: "failed",
          version: request.version,
          message:
            "This server makes no update checks (switched off, air-gapped, or a build with no release channel).",
          at: new Date().toISOString(),
        },
        owner,
      );
      return 1;
    }
    const current = serverVersion();
    await applyUpdate({ mode: "system", dataDir, base: where.url, ...request, current, owner });
    return 0;
  }
  if (argv.includes("--user")) {
    const channel = CHANNELS.find((c) => c === flag("--channel"));
    const dataDir = flag("--data");
    const version = flag("--version");
    const base = flag("--base");
    const current = flag("--current");
    if (!channel || !dataDir || !version || !base || !current) {
      console.error("apply-main: --user needs --data, --channel, --version, --base and --current.");
      return 2;
    }
    await applyUpdate({ mode: "user", dataDir, base, channel, version, current });
    return 0;
  }
  console.error("apply-main: use --system (from turnpanel-update.service) or --user.");
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(`apply-main: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
