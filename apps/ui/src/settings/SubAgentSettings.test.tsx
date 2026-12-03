import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { ModelsSettings } from "./ModelsSettings";

const admin = { ...marketing, role: "admin" as const };
const harness = (id: string, label: string, anyModel: boolean) => ({
  id,
  label,
  installed: true,
  loginFlow: "none",
  logins: [],
  permissionMode: "ask",
  permissionModes: [{ id: "ask", label: "Ask first", description: "Asks first." }],
  capabilities: {
    anyModel,
    steering: true,
    compaction: false,
    modelSwitch: false,
    images: true,
    nativeSkills: true,
  },
});
const settings = {
  description: null,
  defaultHarnessModel: null,
  subagentHarnesses: null,
  fallbackModel: null,
  backgroundModel: null,
  idleTimeoutMinutes: 10,
  concurrentJobLimit: 4,
  maxSubagents: 0,
  browserCdp: false,
  browserMaxTabs: 20,
  autoContinue: true,
  autoContinueLimit: 5,
};

const tools = (saved: unknown[], current: unknown = null) => ({
  "space.settings.get": () => ({ ...settings, subagentHarnesses: current }),
  "space.settings.set": (input: unknown) => {
    saved.push(input);
    return settings;
  },
  "models.list": () => ({ items: [], hostedModels: { available: false } }),
  "harnesses.list": () => ({
    items: [harness("pi", "pi", true), harness("claude-code", "Claude Code", false)],
  }),
  "harnesses.models": () => ({
    harness: "claude-code",
    items: [
      { id: "claude-sonnet-5-5", label: "Sonnet 5.5", options: [] },
      { id: "claude-haiku-5", label: "Haiku 5", options: [] },
    ],
    defaultModel: null,
    source: "reported",
    note: null,
  }),
});

describe("the sub-agent allow list", () => {
  it("allows any installed harness until an admin narrows it to chosen harnesses and models", async () => {
    const saved: unknown[] = [];
    renderPage(<ModelsSettings />, { space: admin, tools: tools(saved) });
    const user = userEvent.setup();
    const any = await screen.findByRole("switch", { name: "Any installed harness and model" });
    expect(any).toBeChecked();
    await user.click(any);
    // Both harnesses start allowed on all models; drop pi and limit Claude Code to one model.
    await user.click(await screen.findByRole("checkbox", { name: "pi" }));
    await user.click(screen.getByRole("combobox", { name: "Models for Claude Code" }));
    await user.click(await screen.findByRole("option", { name: "Chosen models" }));
    await user.click(await screen.findByRole("checkbox", { name: "Sonnet 5.5" }));
    const buttons = screen.getAllByRole("button", { name: "Save" });
    await user.click(buttons[buttons.length - 1] as HTMLElement);
    await waitFor(() =>
      expect(saved).toEqual([
        { subagentHarnesses: [{ harness: "claude-code", models: ["claude-sonnet-5-5"] }] },
      ]),
    );
  });

  it("shows the saved list and leaves it read-only for a member", async () => {
    renderPage(<ModelsSettings />, {
      me: { id: "usr_01j0000000000000000000sam", role: "member" },
      space: { ...marketing, role: "member" as const },
      tools: tools([], [{ harness: "pi", models: "all" }]),
    });
    const any = await screen.findByRole("switch", { name: "Any installed harness and model" });
    expect(any).not.toBeChecked();
    expect(any).toBeDisabled();
    expect(await screen.findByRole("checkbox", { name: "pi" })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "pi" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Claude Code" })).not.toBeChecked();
  });
});
