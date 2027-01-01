import { HARNESS_CATALOGUE } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import type { Database } from "../storage/database.js";
import { installedHarnessKinds } from "./harness-kinds.js";

/** A space whose install records name these harnesses. */
const space = (...harnesses: string[]) =>
  ({
    all: () =>
      harnesses.map((harness) => ({ harness, version: "1.0.0", installed_at: "", installed_by: null })),
  }) as unknown as Database;

describe("installed harness kinds", () => {
  it("lists what comes with TurnPanel when nothing else is installed, or there is no space", () => {
    expect(installedHarnessKinds([])).toEqual(["pi"]);
    expect(installedHarnessKinds([space()])).toEqual(["pi"]);
  });

  it("lists each harness installed in any space once, in catalogue order", () => {
    expect(installedHarnessKinds([space("codex"), space("claude-code", "codex")])).toEqual([
      "pi",
      "claude-code",
      "codex",
    ]);
  });

  it("never returns a name that isn't a catalogue id", () => {
    const kinds = installedHarnessKinds([space("sam-laptop", "sam@example.org", "codex")]);
    expect(kinds).toEqual(["pi", "codex"]);
    const known = HARNESS_CATALOGUE.map((h) => h.id);
    expect(kinds.every((kind) => known.includes(kind))).toBe(true);
  });
});
