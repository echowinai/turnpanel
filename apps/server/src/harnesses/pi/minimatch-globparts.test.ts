import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The pi package and the minimatch it loads (pi 1.4.0 pinned minimatch 10.2.6; 1.5.2 pins 11.0.3, which has the fix,
// and bundles a copy of it into its own scripts).
const piDir = realpathSync(new URL("../../../node_modules/@earendil-works/pi-coding-agent", import.meta.url));
const piRequire = createRequire(join(piDir, "package.json"));
type MinimatchOptions = { nocase?: boolean; optimizationLevel?: number };
const { Minimatch } = piRequire("minimatch") as {
  Minimatch: new (pattern: string, options?: MinimatchOptions) => { set: unknown[][] };
};

function piScripts(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith(".js"))
    .map((e) => join(e.parentPath, e.name));
}

// Each `**/../<p>/<p>` group doubles the glob parts under optimizationLevel 2.
const GROUPS = 12;
const PATTERN = `${"**/../a/b/".repeat(GROUPS)}c`;

// GHSA-g3hv-75wg-m249: minimatch < 11.0.1 lets a pattern like PATTERN grow globParts exponentially in
// firstPhasePreProcess(), then compares every pair in secondPhasePreProcess(). Both run only when a caller
// sets optimizationLevel to 2 or more. pi matches model globs (model-resolver, with nocase) and package
// filters (package-manager) with the default level 1, so the amplification is not reachable.
describe("pi's minimatch globParts amplification (GHSA-g3hv-75wg-m249)", () => {
  it("never sets optimizationLevel outside minimatch's own code", () => {
    // minimatch's own reads: 10.x's `optimizationLevel = 1 } = this.options` and `>= 1`/`>= 2` checks, 11.x's
    // `(options.optimizationLevel ?? 1) >= 2`, its `"optimizationLevel 2: too many patterns"` RangeError, and
    // pi 1.8.0's cachedMinimatch optionsKey switch, which only weighs `"optimizationLevel":if(v===void 0...`
    // into a cache-key number.
    const internal =
      /^optimizationLevel\s*(?:=\s*1\s*\}\s*=\s*this\.options|>=\s*[12]|\?\?\s*1\s*$|"\s*:\s*if\(\w===void 0|\s2:\s+too many patterns)/;
    for (const file of piScripts(join(piDir, "dist"))) {
      const source = readFileSync(file, "utf8");
      for (const m of source.matchAll(/optimizationLevel[^,;)]{0,40}/g)) {
        expect(m[0], `${file} sets optimizationLevel`).toMatch(internal);
      }
    }
  });

  it("keeps a **/../ chain to a single pattern at the default level", () => {
    for (const options of [{}, { nocase: true }]) {
      const started = performance.now();
      const mm = new Minimatch(PATTERN, options);
      expect(mm.set).toHaveLength(1);
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });

  // 11.0.1 caps the growth at braceExpandMax and skips the pairwise pass past 1000 parts, so this small
  // pattern doubles on every release; it shows the level, not the version, decides reachability.
  it("amplifies the same pattern only when optimizationLevel is 2", () => {
    expect(new Minimatch(PATTERN, { optimizationLevel: 2 }).set).toHaveLength(2 ** GROUPS);
  });
});
