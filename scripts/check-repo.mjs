#!/usr/bin/env node
// Repository rules that a formatter can't express (CONTRIBUTING.md, config-and-air-gap.md §1-2):
// - process.env is read only in packages/config;
// - the UI never calls crypto.randomUUID (missing on http origins);
// - no TurnPanel host name appears in core at all, not even in packages/config: everything that talks to
//   TurnPanel's own services is the add-on's (docs/specs/addon.md). The few files that must name a host are
//   listed in HOSTS_ALLOWED;
// - no em dashes anywhere;
// - no placeholder copy in the product ("Coming in this build"): a part that isn't built is left out (design.md
//   principle 7; it once greeted a new cloud computer's owner, ticket #185).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
  encoding: "utf8",
})
  .split("\n")
  .filter(
    (f) =>
      f &&
      !f.startsWith("docs/spikes/") &&
      /\.(ts|tsx|js|mjs|cjs|json|md|toml|css|html|sh|go|rs|ya?ml)$/.test(f),
  );

const EM_DASH = String.fromCharCode(0x2014);
const TURNPANEL_HOSTS = /turnpanel\.com|trnp\.nl|echo\.win/i;
/** Files that must name a TurnPanel host. The add-on's manifest address is never one of them: official builds inject it. */
const HOSTS_ALLOWED = [
  // This rule itself.
  "scripts/check-repo.mjs",
  // The public vulnerability reporting policy names the monitored contact.
  "SECURITY.md",
];
/** Folders whose code knows v1's formats (the first-start importer, v1-migration.md), which may name v1's hosts. */
const HOSTS_ALLOWED_PREFIXES = ["apps/server/src/import-v1/"];
const problems = [];
const isCode = (f) => /\.(ts|tsx|js|mjs|cjs)$/.test(f);
const PLACEHOLDER_COPY = /coming in this build|coming soon|this part isn'?t available yet/i;
const isProduct = (f) =>
  /^(apps|packages)\/[^/]+\/src\//.test(f) && isCode(f) && !/\.(test|e2e\.test)\.[cm]?[tj]sx?$/.test(f);

for (const file of files) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    const where = `${file}:${i + 1}`;
    if (line.includes(EM_DASH)) problems.push(`${where}: em dash; use a colon, comma or parentheses instead`);
    if (isProduct(file) && PLACEHOLDER_COPY.test(line))
      problems.push(`${where}: placeholder copy; leave an unbuilt part out instead (design.md principle 7)`);
    if (
      isCode(file) &&
      !file.startsWith("packages/config/") &&
      // The pi extension runs inside pi, started by TurnPanel's pi adapter, which hands it TURNPANEL_URL,
      // TURNPANEL_TOKEN and TURNPANEL_PERMISSION_MODE through its environment; it has no config module to ask.
      !file.startsWith("packages/pi-extension/") &&
      // The standalone child-process fixtures exercise the environment TurnPanel gives to space services.
      file !== "apps/server/src/server.local-space.e2e.test.ts" &&
      file !== "scripts/check-repo.mjs" &&
      // The developer launcher passes the shell's environment (PATH and the like) on to the processes it starts.
      file !== "scripts/dev.mjs" &&
      // Release scripts read their secrets from the environment the workflow gives them (addon.md §2.1).
      !file.startsWith("scripts/") &&
      !file.startsWith("packaging/scripts/") &&
      !file.startsWith("apps/desktop/scripts/") &&
      // So does the base image publisher (base-image.md section 6).
      !file.startsWith("images/base/publish.") &&
      /process\.env\b/.test(line)
    ) {
      problems.push(`${where}: process.env is read only in packages/config (config-and-air-gap.md §1)`);
    }
    // crypto.randomUUID exists only on secure origins, and the UI is often opened over plain http on a LAN.
    if (
      file.startsWith("apps/ui/src/") &&
      isCode(file) &&
      file !== "apps/ui/src/design/random-id.ts" &&
      !file.includes(".test.") &&
      /crypto\.randomUUID\b/.test(line)
    ) {
      problems.push(
        `${where}: crypto.randomUUID is missing on http origins; use randomId() from design/random-id`,
      );
    }
    // A text link is the `.link` class (design.md, "Links"): its ink keeps clear of body text in every space
    // colour and its underline is always there. A link put together from the splash ink and an underline isn't.
    if (
      file.startsWith("apps/ui/src/") &&
      isCode(file) &&
      /\btext-splash-ink\b/.test(line) &&
      /(^|[\s"'`:])underline\b/.test(line)
    ) {
      problems.push(
        `${where}: a text link uses the link class, not text-splash-ink with an underline (design.md, "Links")`,
      );
    }
    if (
      !HOSTS_ALLOWED.includes(file) &&
      !HOSTS_ALLOWED_PREFIXES.some((p) => file.startsWith(p)) &&
      TURNPANEL_HOSTS.test(line)
    ) {
      problems.push(
        `${where}: no TurnPanel host may appear in core; calls to TurnPanel's services go through the add-on (docs/specs/addon.md)`,
      );
    }
  });
}

if (problems.length) {
  console.error(problems.join("\n"));
  console.error(`\n${problems.length} problem(s).`);
  process.exit(1);
}
console.log(`check-repo: ${files.length} files OK`);
