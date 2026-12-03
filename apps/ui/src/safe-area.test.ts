import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(process.cwd(), "apps/ui/src/index.css"), "utf8");

describe("safe-area insets", () => {
  it("starts the UI at the plain top inset, so the header sits right below the status bar or notch", () => {
    expect(css).toMatch(/--safe-top:\s*env\(safe-area-inset-top, 0px\);/);
  });

  it("adds no extra top frame for the installed iOS app", () => {
    const declarations = css.match(/--safe-top:[^;]*;/g) ?? [];
    expect(declarations).toEqual(["--safe-top: env(safe-area-inset-top, 0px);"]);
    expect(css).not.toMatch(/display-mode:\s*standalone/);
  });
});
