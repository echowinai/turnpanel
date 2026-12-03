import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function releaseVersion({ refType, refName, channel, runNumber, edition }) {
  if (refType === "tag") {
    const version = refName.replace(/^v/, "");
    if (!/^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/.test(version)) {
      throw new Error(`Invalid release tag: ${refName}`);
    }
    if (/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) return { version, channel: "stable" };
    if (/-beta(?:\.|$)/.test(version)) {
      if (edition === "personal") throw new Error("Promote a tested Personal nightly with channel=beta.");
      return { version, channel: "beta" };
    }
    throw new Error("Only plain and -beta tags are released");
  }
  if (channel !== "nightly") throw new Error("A branch run is always a nightly");
  if (!/^[1-9][0-9]*$/.test(String(runNumber))) throw new Error("Missing Community build number");
  // The nightly train must sort after the already-published 0.0.2 beta on both editions.
  return { version: `0.0.3-nightly.${runNumber}`, channel: "nightly" };
}

export function communityBuild(runs) {
  const run = runs
    .filter(
      (r) =>
        r.status === "completed" &&
        r.conclusion === "success" &&
        r.event === "workflow_dispatch" &&
        r.display_title !== "Promote Server Edition beta" &&
        r.head_branch === "main",
    )
    .sort((a, b) => b.run_number - a.run_number)[0];
  if (!run) throw new Error("No successfully published Community nightly is available");
  return run;
}

function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8" });
}

function main() {
  const env = process.env;
  let runNumber = env.GITHUB_RUN_NUMBER;
  if (env.RELEASE_EDITION === "personal" && env.GITHUB_REF_TYPE !== "tag") {
    const repo = env.GITHUB_REPOSITORY;
    const response = JSON.parse(
      gh([
        "api",
        "--method",
        "GET",
        `repos/${repo}/actions/workflows/release.yml/runs`,
        "-f",
        "status=success",
        "-f",
        "branch=main",
        "-f",
        "event=workflow_dispatch",
        "-f",
        "per_page=100",
        "--jq",
        "{workflow_runs: [.workflow_runs[] | {status, conclusion, event, head_branch, run_number, display_title}]}",
      ]),
    );
    const run = communityBuild(response.workflow_runs);
    runNumber = run.run_number;
  }
  const result = releaseVersion({
    refType: env.GITHUB_REF_TYPE,
    refName: env.GITHUB_REF_NAME,
    channel: env.RELEASE_CHANNEL,
    runNumber,
    edition: env.RELEASE_EDITION,
  });
  appendFileSync(env.GITHUB_OUTPUT, `version=${result.version}\nchannel=${result.channel}\n`);
  console.log(`Releasing ${result.version} on ${result.channel}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
