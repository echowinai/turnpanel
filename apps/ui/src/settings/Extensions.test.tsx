import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { ExtensionsSettings } from "./Extensions";

const space = { ...marketing, role: "admin" as const };
const item = (over: object = {}) => ({
  extensionId: "example.org/sales-desk",
  version: "1.0.0",
  name: "Sales desk",
  description: "Lead follow-up skills",
  license: "MIT",
  where: "catalogue",
  publisher: null,
  signatureOk: true,
  installedVersion: null,
  installCount: null,
  ...over,
});
const plan = {
  extensionId: "example.org/sales-desk",
  version: "1.0.0",
  name: "Sales desk",
  description: "Lead follow-up skills",
  license: "MIT",
  compatible: true,
  compatibility: "ok",
  signature: { ok: true, reason: "valid", publisher: "Example Org" },
  digest: "abc123",
  mode: "install",
  installedVersion: null,
  resources: [
    {
      id: "follow-up",
      kind: "skill",
      destination: "skills/follow-up",
      optional: false,
      action: "add",
      note: null,
      files: 1,
      summary: null,
      shown: [{ path: "SKILL.md", text: "Write a polite follow-up." }],
    },
  ],
  requirements: { capabilities: [], integrations: [], models: [] },
  onboarding: [],
  blockers: [],
  warnings: [],
};

describe("extensions settings", () => {
  it("lists the installed ones first", async () => {
    renderPage(<ExtensionsSettings />, {
      space,
      tools: {
        "extensions.list": (input) => ({
          items: [item({ where: (input as { from: string }).from, installedVersion: "1.0.0" })],
          unavailable: null,
        }),
      },
    });
    expect(await screen.findByText("Sales desk")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Update" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument();
  });

  it("shows the plan with the skill text before installing, then installs against its digest", async () => {
    const installed: unknown[] = [];
    renderPage(<ExtensionsSettings />, {
      space,
      tools: {
        "extensions.list": (input) => ({
          items: (input as { from: string }).from === "catalogue" ? [item()] : [],
          unavailable: null,
        }),
        "extensions.plan": () => plan,
        "extensions.install": (input) => {
          installed.push(input);
          return {
            extensionId: plan.extensionId,
            version: "1.0.0",
            written: [{ id: "follow-up", kind: "skill", path: "x" }],
            onboarding: [],
            automationsOff: [],
          };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: "Catalogue" }));
    await user.click(await screen.findByRole("button", { name: "Install" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("follow-up")).toBeInTheDocument();
    expect(within(dialog).getByText("Read SKILL.md")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Install" }));
    expect(await within(dialog).findByText(/Installed 1 resources/)).toBeInTheDocument();
    expect(installed[0]).toMatchObject({
      source: { kind: "catalogue", extensionId: "example.org/sales-desk" },
      include: ["follow-up"],
      expectedDigest: "abc123",
    });
  });

  it("will not install a plan that has blockers", async () => {
    renderPage(<ExtensionsSettings />, {
      space,
      tools: {
        "extensions.list": (input) => ({
          items: (input as { from: string }).from === "catalogue" ? [item()] : [],
          unavailable: null,
        }),
        "extensions.plan": () => ({ ...plan, blockers: ["Needs a newer TurnPanel."] }),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: "Catalogue" }));
    await user.click(await screen.findByRole("button", { name: "Install" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("Needs a newer TurnPanel.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Install" })).toBeDisabled();
  });
});
