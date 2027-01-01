import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Pair by the staged instance's identity, never by the order of the nodes in the cluster.
export function devContainerNode(dev, name, run = spawnSync) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name))
    throw new Error("Invalid Lima instance name in .dev/lima-node");
  const cache = join(dev, `lima-${name}.id`);
  const valid = /^node_[a-z0-9]{26}$/;
  const options = { encoding: "utf8", timeout: 10000 };
  const read = () =>
    run(
      "limactl",
      [
        "shell",
        "--workdir=/",
        name,
        "--",
        "sudo",
        "-u",
        "turnpanel",
        "cat",
        "/var/lib/turnpanel/data/node/node.json",
      ],
      options,
    );
  let result = read();
  if (result.status !== 0) {
    // dev-link starts and reconnects Lima independently. Keep placement pinned while it is offline.
    if (existsSync(cache)) {
      const cached = readFileSync(cache, "utf8").trim();
      if (valid.test(cached)) return cached;
    }
    run("limactl", ["start", "-y", name], { ...options, timeout: 120000 });
    result = read();
  }
  if (result.status !== 0)
    throw new Error(
      `Could not identify the container node in ${name}. Check that Lima is staged and running.`,
    );
  let id;
  try {
    id = JSON.parse(result.stdout).id;
  } catch {
    throw new Error(`Unreadable container node identity in ${name}.`);
  }
  if (typeof id !== "string" || !valid.test(id))
    throw new Error(`Invalid container node identity in ${name}.`);
  writeFileSync(cache, `${id}\n`, { mode: 0o600 });
  return id;
}
