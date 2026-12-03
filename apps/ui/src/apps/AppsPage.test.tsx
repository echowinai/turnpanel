import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { AppsPage } from "./AppsPage";

const ID = "app_01j00000000000000000000000";
const draft = {
  id: ID,
  name: "Reading tracker",
  description: "Books to read",
  version: "0.1.0",
  status: "draft" as const,
  enabled: true,
  capabilities: ["storage", "net:api.example.org"],
  views: [],
  problem: null,
};
const live = { ...draft, id: "app_01j00000000000000000000001", name: "Budget", status: "installed" as const };

describe("apps page", () => {
  it("lists apps with what they may do in plain words", async () => {
    renderPage(<AppsPage />, { tools: { "apps.list": () => ({ items: [draft, live] }) } });
    expect(await screen.findByRole("region", { name: "Reading tracker" })).toBeInTheDocument();
    expect(screen.getAllByText("Send requests to api.example.org")).toHaveLength(2);
    expect(screen.getByText("Draft")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open" })).toBeInTheDocument();
  });

  it("offers no New app button: a job builds apps", async () => {
    renderPage(<AppsPage />, { tools: { "apps.list": () => ({ items: [] }) } });
    expect(await screen.findByText("No apps in this space yet")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New app" })).toBeNull();
    expect(screen.getByRole("link", { name: "Start a job" })).toBeInTheDocument();
  });

  it("asks before installing an app that wants more than storage, then installs the hash it showed", async () => {
    const calls: unknown[] = [];
    renderPage(<AppsPage />, {
      tools: {
        "apps.list": () => ({ items: [draft] }),
        "apps.install": (input) => {
          calls.push(input);
          const approved = (input as { approvedHash?: string }).approvedHash;
          return {
            status: approved ? "installed" : "needs_approval",
            appId: ID,
            version: "0.1.0",
            manifestHash: "h1",
            updated: false,
            capabilities: [
              {
                capability: "net:api.example.org",
                description: "Send requests to api.example.org",
                added: true,
              },
            ],
          };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Install" }));
    expect(await screen.findByText("Install Reading tracker?")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Approve and install" }));
    await waitFor(() => expect(calls).toEqual([{ appId: ID }, { appId: ID, approvedHash: "h1" }]));
  });

  it("uninstalls after a confirmation and can keep or delete the files", async () => {
    const calls: unknown[] = [];
    renderPage(<AppsPage />, {
      tools: {
        "apps.list": () => ({ items: [live] }),
        "apps.uninstall": (input) => {
          calls.push(input);
          return { ok: true };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Uninstall" }));
    await user.click(screen.getByRole("checkbox", { name: /delete its files/ }));
    await user.click(screen.getAllByRole("button", { name: "Uninstall" }).at(-1) as HTMLElement);
    await waitFor(() => expect(calls).toEqual([{ appId: live.id, removeFiles: true }]));
  });

  it("shows what a test found", async () => {
    renderPage(<AppsPage />, {
      tools: {
        "apps.list": () => ({ items: [draft] }),
        "apps.test": () => ({
          ok: false,
          build: { ok: true, errors: [], warnings: [], bytes: 20480 },
          problems: [],
          dependencies: [],
          capabilities: [],
          rendered: false,
          renderNote: "No browser is available.",
          screenshots: [],
          console: [],
          lint: [{ rule: "contrast", message: "Text on the header is too faint.", blocking: true }],
        }),
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Test" }));
    expect(await screen.findByText("Text on the header is too faint.")).toBeInTheDocument();
    expect(screen.getByText(/Needs work/)).toBeInTheDocument();
  });
});
