// Grant a directory to the dedicated Linux machine. Space-level grants still go through space.folders.add.
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { checkShare, shareRisk } from "../dist/spaces/folders.js";

const [operation, name, path, mode = "ro"] = process.argv.slice(2);
const vm = "tp-containers";
const info = JSON.parse(execFileSync("limactl", ["list", "--json", vm], { encoding: "utf8" }));
if (info.status !== "Stopped") throw new Error("Stop the dedicated machine before changing folder grants.");
if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name ?? "") || !["ro", "rw"].includes(mode))
  throw new Error("Choose a short folder name and ro or rw.");
const mountPoint = `/mnt/turnpanel/${name}`;
const mounts = info.config.mounts ?? [];
if (mounts.some((m) => !m.mountPoint?.startsWith("/mnt/turnpanel/")))
  throw new Error("Unexpected mount on this machine. Use a dedicated instance.");
const next = mounts.filter((m) => m.mountPoint !== mountPoint);
if (operation === "grant") {
  if (next.length !== mounts.length) throw new Error("Revoke this name before changing the grant.");
  const options = { home: homedir(), dataDir: resolve(".dev") };
  const location = checkShare(path ?? "", options);
  for (const dataDir of [
    options.dataDir,
    info.LimaHome,
    join(options.home, "Library", "Application Support", "TurnPanel"),
  ]) {
    const risk = shareRisk(location, { ...options, dataDir });
    if (risk) throw new Error(risk);
  }
  if (
    mounts.some(
      (m) =>
        m.location === location ||
        m.location.startsWith(`${location}/`) ||
        location.startsWith(`${m.location}/`),
    )
  )
    throw new Error("Overlapping folder grants are not supported.");
  next.push({ location, mountPoint, writable: mode === "rw" });
} else if (operation !== "revoke" || next.length === mounts.length) throw new Error("No matching grant.");
execFileSync(
  "limactl",
  ["edit", "-y", "--mount-type=virtiofs", "--set", `.mounts = ${JSON.stringify(next)}`, vm],
  { stdio: "inherit" },
);
console.log(
  operation === "grant"
    ? `Grant ${mountPoint} to the space after starting the machine.`
    : `Removed ${mountPoint}`,
);
