// Bind readiness to this Node, worker sources, lockfile and installed file sizes.
// The server's probe deliberately has no developer tools or Node on PATH.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function fingerprint() {
  const hash = createHash("sha256");
  hash.update(JSON.stringify([process.version, process.platform, process.arch]));
  function record(file) {
    const stat = statSync(file);
    if (!stat.isFile() || !stat.size) throw new Error("Missing runtime file");
    hash.update(JSON.stringify([file, stat.size]));
  }
  for (const file of readdirSync(".").sort()) {
    if (
      /^(?:package(?:-lock)?\.json|SHA256SUMS|.*\.sh|(?:worker|protocol|parakeet|readiness|speech-.*|soprano.*)\.mjs)$/.test(
        file,
      ) &&
      !file.endsWith(".test.mjs")
    )
      hash.update(file).update(readFileSync(file));
  }
  for (const line of readFileSync("SHA256SUMS", "utf8").trim().split("\n"))
    record(join("weights", line.split(/\s+/)[1]));
  for (const file of readdirSync("node_modules", { recursive: true }).sort()) {
    if (/\.(?:node|dylib|so(?:\.\d+)*|[cm]?js|json)$/.test(file)) record(join("node_modules", file));
  }
  return hash.digest("hex");
}

try {
  const digest = fingerprint();
  if (process.argv[2] === "--publish") {
    writeFileSync(".runtime/ready.tmp", digest);
    renameSync(".runtime/ready.tmp", ".runtime/ready");
  } else if (readFileSync(".runtime/ready", "utf8") !== digest) throw new Error();
} catch {
  console.error("Incomplete or changed voice installation. Rerun setup.sh.");
  process.exitCode = 1;
}
