import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Outlet } from "react-router";
import { describe, expect, it } from "vitest";
import { SpaceLayout } from "../spaces/SpaceLayout";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { ModelsSettings } from "./ModelsSettings";

const space = { ...marketing, role: "admin" as const };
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

describe("the space's default harness and model", () => {
  it("links the space banner directly to the canonical Background agents page", async () => {
    const { router } = renderPage(<ModelsSettings />, {
      space,
      path: `/spaces/${space.id}/jobs/example`,
      routes: [
        {
          element: <Outlet context={{ spaces: [space] }} />,
          children: [
            {
              path: "/spaces/:spaceId",
              element: <SpaceLayout />,
              children: [{ path: "jobs/:jobId", element: <p>Example chat</p> }],
            },
            { path: "/settings/models", element: <p>Organization models</p> },
          ],
        },
      ],
      tools: {
        "space.settings.get": () => settings,
        "models.list": () => ({ items: [], hostedModels: { available: false } }),
        "harnesses.list": () => ({ items: [] }),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("link", { name: "Set up background agent" }));
    expect(await screen.findByText("Organization models")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/settings/models");
    expect(router.state.location.search).toBe(`?tab=background&space=${space.id}`);
  });

  it("picks a harness, then that harness's own model, and saves them together", async () => {
    const saved: unknown[] = [];
    renderPage(<ModelsSettings />, {
      space,
      tools: {
        "space.settings.get": () => settings,
        "space.settings.set": (input) => {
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
            { id: "default", label: "Default", isDefault: true, resolvesTo: "Opus 5.5", options: [] },
            { id: "claude-sonnet-5-5", label: "Sonnet 5.5", options: [] },
          ],
          defaultModel: "default",
          source: "reported",
          note: null,
        }),
      },
    });
    const user = userEvent.setup();
    expect(await screen.findByText("Chat agent and model")).toBeInTheDocument();
    const background = screen.getByRole("region", { name: "Background agent" });
    const chatDefaults = screen.getByRole("region", { name: "Chat defaults" });
    expect(background.compareDocumentPosition(chatDefaults)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    await user.click(screen.getByRole("combobox", { name: "Default chat agent" }));
    await user.click(await screen.findByRole("option", { name: "Claude Code" }));
    await user.click(await screen.findByRole("button", { name: /^Default chat model: / }));
    const list = await screen.findByRole("radiogroup", { name: "Default chat model" });
    await user.click(within(list).getByRole("radio", { name: "Sonnet 5.5" }));
    await user.keyboard("{Escape}");
    await user.click(screen.getAllByRole("button", { name: "Save" })[0] as HTMLElement);
    await waitFor(() =>
      expect(saved).toEqual([
        {
          defaultHarnessModel: { harness: "claude-code", model: "claude-sonnet-5-5" },
          fallbackModel: null,
        },
      ]),
    );
  });

  it("crosslinks to the canonical Background agents page instead of duplicating the picker", async () => {
    renderPage(<ModelsSettings />, {
      space,
      tools: {
        "space.settings.get": () => ({
          ...settings,
          backgroundAgent: { harness: "claude-code", model: "claude-sonnet-5-5", personId: "usr_sam" },
        }),
        "models.list": () => ({ items: [], hostedModels: { available: false } }),
        "harnesses.list": () => ({ items: [harness("claude-code", "Claude Code", false)] }),
        "harnesses.models": () => ({
          harness: "claude-code",
          items: [],
          defaultModel: null,
          source: "reported",
          note: null,
        }),
      },
    });
    const link = await screen.findByRole("link", { name: "Configure in Models" });
    expect(link).toHaveAttribute("href", "/settings/models?tab=background&space=spc_marketing");
    expect(screen.queryByRole("radiogroup", { name: "Background agent" })).toBeNull();
  });
});
