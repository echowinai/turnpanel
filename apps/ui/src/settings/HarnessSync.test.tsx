import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { HarnessSyncSettings } from "./HarnessSync";

const admin = { ...marketing, role: "admin" as const };
const locations = [
  { harness: "claude-code", label: "Claude Code", skills: ["~/.claude/skills"], memory: [] },
  { harness: "codex", label: "Codex", skills: ["~/.codex/skills"], memory: [] },
];
const report = {
  at: new Date().toISOString(),
  trigger: "person",
  imported: 1,
  skipped: 3,
  flagged: 1,
  items: [
    {
      kind: "skill",
      harness: "claude-code",
      source: "~/.claude/skills/foo",
      name: "foo",
      outcome: "conflict",
      reason: "The space has a different skill of this name. It was kept as it is.",
    },
    {
      kind: "memory",
      harness: "codex",
      source: "~/.codex/AGENTS.md",
      name: "deploys-on-tuesdays",
      outcome: "imported",
    },
  ],
};

function tools(calls: { tool: string; input: unknown }[], on: boolean) {
  const settings = {
    skills: on,
    memory: on,
    harnesses: ["claude-code", "codex"],
    projectInstructions: false,
  };
  return {
    "harnesses.sync.get": () => ({ settings, locations, lastReport: on ? report : null }),
    "harnesses.sync.set": (input: unknown) => {
      calls.push({ tool: "harnesses.sync.set", input });
      return settings;
    },
    "harnesses.sync.run": (input: unknown) => {
      calls.push({ tool: "harnesses.sync.run", input });
      return report;
    },
  };
}

describe("sync from harnesses", () => {
  it("respects an explicit opt-out, and Import now waits for it", async () => {
    const calls: { tool: string; input: unknown }[] = [];
    renderPage(<HarnessSyncSettings />, { space: admin, tools: tools(calls, false) });
    const user = userEvent.setup();
    const skills = await screen.findByRole("switch", { name: "Sync skills from harnesses" });
    expect(skills).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Import now" })).toBeDisabled();
    await user.click(skills);
    await user.click(screen.getByRole("checkbox", { name: /Codex/ }));
    await waitFor(() =>
      expect(calls).toEqual([
        { tool: "harnesses.sync.set", input: { skills: true } },
        { tool: "harnesses.sync.set", input: { harnesses: ["claude-code"] } },
      ]),
    );
  });

  it("runs Import now and shows what was imported and flagged", async () => {
    const calls: { tool: string; input: unknown }[] = [];
    renderPage(<HarnessSyncSettings />, { space: admin, tools: tools(calls, true) });
    const user = userEvent.setup();
    expect(await screen.findByRole("switch", { name: "Sync skills from harnesses" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Sync memory from harnesses" })).toBeChecked();
    await user.click(await screen.findByRole("button", { name: "Import now" }));
    await waitFor(() => expect(calls).toContainEqual({ tool: "harnesses.sync.run", input: {} }));
    expect(screen.getByText(/1 imported, 3 skipped, 1 flagged/)).toBeInTheDocument();
    expect(screen.getByText("Conflict")).toBeInTheDocument();
    expect(screen.getByText("Skill foo")).toBeInTheDocument();
    expect(screen.getByText("Memory deploys-on-tuesdays")).toBeInTheDocument();
  });
});
