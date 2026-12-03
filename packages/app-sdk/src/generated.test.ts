// Excluded from the package's tsc build (it reads files with node); vitest runs it.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { render } from "../scripts/generate-tools.mjs";
import { APP_TOOL_NAMES } from "./index.js";

describe("the generated tool list", () => {
  it("matches the tools packages/api exposes to apps", async () => {
    const committed = readFileSync(new URL("./generated/tools.gen.ts", import.meta.url), "utf8");
    // Regenerate with `pnpm --filter @turnpanel/app-sdk generate` when this fails.
    expect(await render()).toBe(committed);
    expect(APP_TOOL_NAMES).toContain("db.query");
  });
});
