#!/usr/bin/env node
// Release state is stored through authenticated CI storage, never inferred from a partially uploaded image.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const policy = JSON.parse(readFileSync(new URL("../config/base-image.json", import.meta.url), "utf8"));
export const imagePaths = (paths) =>
  paths.filter((p) => policy.paths.some((root) => (root.endsWith("/") ? p.startsWith(root) : p === root)));
export function planRelease({
  commit,
  previous,
  existing,
  paths,
  tags = [],
  published = [],
  force = false,
  now = new Date(),
}) {
  if (existing) {
    if (existing.commit !== commit) throw new Error("Image commit index does not match the release commit");
    return { ...existing, rebuild: false, reason: "already released for this commit" };
  }
  const changedPaths = imagePaths(paths);
  if (previous && !force && changedPaths.length === 0)
    return { ...previous, rebuild: false, reason: "no image inputs changed", changedPaths: [] };
  const prefix = `base-${now.getUTCFullYear()}.${now.getUTCMonth() + 1}.`;
  // Versions published before tagging began exist only in storage, so both are counted.
  const n =
    Math.max(
      0,
      ...[...tags, ...published]
        .filter((t) => t.startsWith(prefix))
        .map((t) => Number(t.slice(prefix.length)))
        .filter(Number.isInteger),
    ) + 1;
  return {
    version: `${prefix}${n}`,
    commit,
    previous: previous?.version ?? null,
    rebuild: true,
    reason: force ? "forced" : previous ? "image inputs changed" : "first tracked image release",
    changedPaths,
  };
}

function command(bin, args) {
  try {
    return execFileSync(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    throw new Error(`${bin} ${args[0]} failed; no credentials or command output is logged`);
  }
}
function storage(env) {
  for (const k of ["R2_ACCOUNT_ID", "R2_BUCKET", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"])
    if (!env[k]) throw new Error(`${k} is required`);
  const endpoint = `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  const aws = (args) => command("aws", [...args, "--endpoint-url", endpoint]);
  return {
    get(key) {
      const keys = JSON.parse(
        aws([
          "s3api",
          "list-objects-v2",
          "--bucket",
          env.R2_BUCKET,
          "--prefix",
          key,
          "--query",
          "Contents[].Key",
        ]),
      );
      if (!keys?.includes(key)) return null;
      aws(["s3", "cp", `s3://${env.R2_BUCKET}/${key}`, ".image-state.json", "--only-show-errors"]);
      return JSON.parse(readFileSync(".image-state.json", "utf8"));
    },
    versions(prefix) {
      const keys = JSON.parse(
        aws([
          "s3api",
          "list-objects-v2",
          "--bucket",
          env.R2_BUCKET,
          "--prefix",
          `${prefix}/base-`,
          "--query",
          "Contents[].Key",
        ]),
      );
      return [...new Set((keys ?? []).map((k) => k.slice(prefix.length + 1).split("/")[0]))];
    },
    put(key, value) {
      writeFileSync(".image-state.json", JSON.stringify(value));
      aws([
        "s3",
        "cp",
        ".image-state.json",
        `s3://${env.R2_BUCKET}/${key}`,
        "--content-type",
        "application/json",
        "--cache-control",
        "no-cache",
        "--only-show-errors",
      ]);
    },
  };
}
function ownsVersion(version, commit, store, prefix) {
  return ["arm64", "amd64"].every((arch) => {
    const m = store.get(`${prefix}/${version}/manifest-${arch}.json`);
    return !m || m.commit === commit;
  });
}
export async function verifyImages(plan, { getManifest, checkAsset }) {
  for (const arch of policy.architectures) {
    const manifest = await getManifest(arch === "aarch64" ? "arm64" : "amd64");
    if (
      !manifest ||
      manifest.version !== plan.version ||
      manifest.commit !== plan.commit ||
      manifest.arch !== (arch === "aarch64" ? "arm64" : "amd64")
    )
      throw new Error(`Missing or mismatched ${arch} image for ${plan.version}`);
    await checkAsset(manifest);
  }
}
async function main() {
  const env = process.env;
  const mode = process.argv[2];
  if (mode === "flag") {
    console.log(JSON.stringify({ base_image_release: imagePaths(process.argv.slice(3)).length > 0 }));
    return;
  }
  const store = storage(env);
  const prefix = "v2/base-images";
  const git = (...args) => command("git", args);
  if (mode === "plan") {
    const commit = git("rev-parse", "HEAD");
    const previous = store.get(`${prefix}/latest/release.json`);
    const existing = store.get(`${prefix}/commits/${commit}.json`);
    const paths = git("diff-tree", "--root", "--no-commit-id", "--name-only", "-r", commit).split("\n");
    const changed = previous ? git("diff", "--name-only", previous.commit, commit).split("\n") : paths;
    const tags = git("tag", "--list", "base-*").split("\n");
    const published = store.versions(prefix);
    let plan = planRelease({
      commit,
      previous,
      existing,
      paths: changed,
      tags,
      published,
      force: env.FORCE_IMAGE === "true",
    });
    // A tag reserves the version even if a matrix job fails. Re-runs resume that same version.
    if (plan.rebuild && !env.PIN_IMAGE) {
      const reserved = git("tag", "--points-at", commit, "--list", "base-*")
        .split("\n")
        .filter(Boolean)
        // A tag on a version another commit already published is a collision, not a reservation.
        .filter((v) => !published.includes(v) || ownsVersion(v, commit, store, prefix))
        .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
        .at(-1);
      if (reserved) plan.version = reserved;
      else {
        git("tag", plan.version, commit);
        git("push", "origin", `refs/tags/${plan.version}`);
      }
      plan.security = env.SECURITY_IMAGE === "true";
      plan.notes = git(
        "log",
        "--format=- %s",
        `${previous ? `${previous.commit}..` : ""}${commit}`,
        "--",
        ...policy.paths,
      );
      plan.run = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
    }
    if (env.PIN_IMAGE) {
      const pinned = store.get(`${prefix}/${env.PIN_IMAGE}/release.json`);
      if (!pinned) throw new Error("Rollback image has no completed release metadata");
      plan = { ...pinned, rebuild: false, reason: "explicit rollback pin" };
    }
    writeFileSync("image-release.json", JSON.stringify(plan, null, 2));
    for (const [k, v] of Object.entries({ version: plan.version, rebuild: plan.rebuild }))
      appendFileSync(env.GITHUB_OUTPUT, `${k}=${v}\n`);
  } else if (mode === "complete" || mode === "verify") {
    const plan = JSON.parse(readFileSync("image-release.json", "utf8"));
    await verifyImages(plan, {
      getManifest: (arch) => store.get(`${prefix}/${plan.version}/manifest-${arch}.json`),
      checkAsset: async (m) => {
        const { createPublicKey, verify } = await import("node:crypto");
        const keys = JSON.parse(env.RELEASE_PUBLIC_KEYS);
        const key = keys.find((k) => k.keyId === m.keyId);
        if (!key) throw new Error("Image signing key is not trusted");
        const raw = Buffer.from(key.publicKey, "base64");
        const publicKey = key.publicKey.includes("BEGIN")
          ? key.publicKey
          : createPublicKey({
              key:
                raw.length === 32
                  ? Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw])
                  : raw,
              format: "der",
              type: "spki",
            });
        if (
          !verify(
            null,
            Buffer.from(`turnpanel-asset-v1\n${m.name}\n${m.version}\n${m.sha256}`),
            publicKey,
            Buffer.from(m.signature, "base64"),
          )
        )
          throw new Error("Invalid image signature");
        for (const [url, size] of [
          [m.url, m.size],
          [m.compressed.url, m.compressed.size],
        ]) {
          const res = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(30000) });
          if (!res.ok || Number(res.headers.get("content-length")) !== size)
            throw new Error("Published image is not publicly reachable or has the wrong size");
        }
      },
    });
    if (mode === "complete" && plan.rebuild) {
      // All versions are retained. This exceeds keepPrevious without deleting pins used by older apps.
      store.put(`${prefix}/${plan.version}/release.json`, plan);
      for (const arch of ["arm64", "amd64"])
        store.put(
          `${prefix}/latest/manifest-${arch}.json`,
          store.get(`${prefix}/${plan.version}/manifest-${arch}.json`),
        );
      store.put(`${prefix}/latest/release.json`, plan);
      store.put(`${prefix}/commits/${plan.commit}.json`, plan);
    }
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `## Base image ${plan.version}\nRebuilt: ${plan.rebuild}. Reason: ${plan.reason}.\n\nChanged paths:\n${(plan.changedPaths ?? []).map((p) => `- ${p}`).join("\n")}\n\n${plan.notes ?? ""}\n`,
    );
  } else throw new Error("Use plan, complete, verify or flag");
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
