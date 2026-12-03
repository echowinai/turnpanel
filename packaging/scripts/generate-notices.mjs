#!/usr/bin/env node
// Generates NOTICES.md: the third-party software in every artifact, from the lockfiles
// (docs/specs/distribution.md section 6). Settings, About shows the result.
//
//   node packaging/scripts/generate-notices.mjs [--out dist/NOTICES.md]
//
// npm packages: `pnpm licenses list --prod` for the server, CLI and UI. Rust crates: `cargo metadata`
// for apps/vmm. Go modules: `go list -m` for apps/guest-agent. Bundled programs
// (Node.js, llama-server, libkrun, gvproxy, restic and others) from the files that pin their versions.
// A tool that is missing is reported and skipped with a warning; the release workflow runs with all
// three installed and treats a warning as a failure (--strict).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
const out = resolve(args.includes("--out") ? args[args.indexOf("--out") + 1] : join(root, "dist/NOTICES.md"));
const strict = args.includes("--strict");
const warnings = [];

/** Runs a command; returns its stdout, or undefined (and a warning) when it is missing or fails. */
function run(cmd, cmdArgs, cwd) {
  try {
    return execFileSync(cmd, cmdArgs, {
      cwd,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    warnings.push(`${cmd} ${cmdArgs.join(" ")} (in ${cwd}) failed: ${String(err.message).split("\n")[0]}`);
    return undefined;
  }
}

const licenseFile = (dir) => {
  if (!dir || !existsSync(dir)) return undefined;
  const name = readdirSync(dir).find((f) => /^(licen[cs]e|copying|notice)(\..*)?$/i.test(f));
  return name ? readFileSync(join(dir, name), "utf8").trim() : undefined;
};

/** @type {Map<string, {name: string, version: string, license: string, url: string, text?: string, from: string}>} */
const entries = new Map();
const add = (e) => entries.set(`${e.name}@${e.version}`, e);

for (const pkg of ["@turnpanel/server", "@turnpanel/cli", "@turnpanel/ui"]) {
  const json = run("pnpm", ["--filter", pkg, "licenses", "list", "--prod", "--json"], root);
  if (!json) continue;
  for (const [license, list] of Object.entries(JSON.parse(json))) {
    for (const item of list) {
      // Our own workspace packages are not third-party.
      if (item.name.startsWith("@turnpanel/")) continue;
      for (const [i, version] of item.versions.entries()) {
        add({
          name: item.name,
          version,
          license,
          url: item.homepage ?? "",
          text: licenseFile(item.paths?.[i]),
          from: "npm",
        });
      }
    }
  }
}

for (const manifest of ["apps/vmm/Cargo.toml", "apps/desktop/src-tauri/Cargo.toml"]) {
  if (!existsSync(join(root, manifest))) continue;
  const json = run(
    "cargo",
    ["metadata", "--format-version", "1", "--locked", "--manifest-path", manifest],
    root,
  );
  if (!json) continue;
  const meta = JSON.parse(json);
  const members = new Set(meta.workspace_members);
  for (const p of meta.packages) {
    if (members.has(p.id)) continue;
    add({
      name: p.name,
      version: p.version,
      license: p.license ?? "see source",
      url: p.repository ?? p.homepage ?? "",
      text: licenseFile(dirname(p.manifest_path)),
      from: "crates.io",
    });
  }
}

const goDir = join(root, "apps/guest-agent");
const goList = run("go", ["list", "-m", "-json", "all"], goDir);
if (goList) {
  // `go list -json` prints concatenated objects, not an array.
  for (const chunk of goList.split(/\n(?=\{)/)) {
    const m = JSON.parse(chunk);
    if (m.Main) continue;
    add({
      name: m.Path,
      version: m.Version ?? "",
      license: "see source",
      url: `https://pkg.go.dev/${m.Path}`,
      text: licenseFile(m.Dir),
      from: "go",
    });
  }
}

// Programs and libraries shipped as built binaries rather than as packages: none of the lockfiles above knows them.
// Each version is read from the file that pins it, so the notices can't drift from what ships.
const pinned = (file, pattern, what) => {
  const text = existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8") : "";
  const found = pattern.exec(text)?.[1];
  if (!found) warnings.push(`the ${what} version wasn't found in ${file}`);
  return found ?? "unknown";
};
const dockerfile = "packaging/docker/Dockerfile";
const stage = "packaging/scripts/stage-macos.mjs";
const bundled = [
  {
    name: "Node.js",
    version: pinned(stage, /node: \{ version: "([^"]+)"/, "Node.js"),
    license: "MIT, with the licences of the software it bundles in its LICENSE",
    url: "https://github.com/nodejs/node",
  },
  {
    name: "npm",
    version: "the one Node.js ships",
    license: "Artistic-2.0",
    url: "https://github.com/npm/cli",
  },
  {
    name: "llama.cpp (llama-server)",
    version: pinned(dockerfile, /ARG LLAMA_CPP_TAG=(\S+)/, "llama.cpp"),
    license: "MIT",
    url: "https://github.com/ggml-org/llama.cpp",
  },
  {
    name: "libkrun",
    version: pinned(dockerfile, /ARG LIBKRUN_VERSION=(\S+)/, "libkrun"),
    license: "Apache-2.0",
    url: "https://github.com/containers/libkrun",
  },
  {
    name: "libkrunfw",
    version: pinned(dockerfile, /ARG LIBKRUNFW_VERSION=(\S+)/, "libkrunfw"),
    license:
      "LGPL-2.1-only, with the Linux kernel inside it under GPL-2.0-only (source in the sources bundle)",
    url: "https://github.com/containers/libkrunfw",
  },
  {
    name: "gvproxy (gvisor-tap-vsock)",
    version: pinned(dockerfile, /ARG GVPROXY_VERSION=(\S+)/, "gvproxy"),
    license: "Apache-2.0",
    url: "https://github.com/containers/gvisor-tap-vsock",
  },
  {
    name: "Caddy (Linux tarball's web server)",
    version: pinned(dockerfile, /ARG CADDY_VERSION=(\S+)/, "Caddy"),
    license: "Apache-2.0",
    url: "https://github.com/caddyserver/caddy",
  },
  {
    name: "GitHub CLI",
    version: pinned("packaging/github-cli.lock.json", /"version": "([^"]+)"/, "gh"),
    license: "MIT",
    url: "https://github.com/cli/cli",
  },
  {
    name: "restic (backups)",
    version: pinned("packaging/restic.lock.json", /"version": "([^"]+)"/, "restic"),
    license: "BSD-2-Clause",
    url: "https://github.com/restic/restic",
  },
  {
    name: "BIP-39 English word list (backup recovery keys)",
    version: "bip-0039 english.txt",
    license: "MIT",
    url: "https://github.com/bitcoin/bips/blob/master/bip-0039/english.txt",
  },
  {
    name: "virglrenderer (Mac app, with libkrun's GPU device)",
    version: "Homebrew's, at build time",
    license: "MIT",
    url: "https://gitlab.freedesktop.org/virgl/virglrenderer",
  },
  {
    name: "MoltenVK (Mac app, with libkrun's GPU device)",
    version: "Homebrew's, at build time",
    license: "Apache-2.0",
    url: "https://github.com/KhronosGroup/MoltenVK",
  },
];
for (const b of bundled) add({ ...b, from: "bundled" });

const sorted = [...entries.values()].sort(
  (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
);
const texts = new Map();
const lines = [
  "# Third-party notices",
  "",
  "TurnPanel includes the software below. Each item keeps its own licence. The base image and libkrunfw also contain GPL software whose complete source is published in the release's sources bundle. The Docker image's Debian packages (Chromium, tini and the rest) keep their copyright files in /usr/share/doc.",
  "",
  `${sorted.length} components.`,
  "",
  "| Component | Version | Licence | Source |",
  "|---|---|---|---|",
];
for (const e of sorted) {
  let ref = "";
  if (e.text) {
    const hash = createHash("sha256").update(e.text).digest("hex").slice(0, 8);
    texts.set(hash, e.text);
    ref = ` (text ${hash})`;
  }
  lines.push(`| ${e.name} | ${e.version} | ${e.license}${ref} | ${e.from} ${e.url} |`);
}
lines.push("", "## Licence texts", "");
for (const [hash, text] of texts) lines.push(`### text ${hash}`, "", "```", text, "```", "");

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${lines.join("\n")}\n`);
for (const w of warnings) console.warn(`warning: ${w}`);
console.log(`wrote ${out} (${sorted.length} components, ${texts.size} distinct licence texts)`);
if (strict && warnings.length) process.exit(1);
