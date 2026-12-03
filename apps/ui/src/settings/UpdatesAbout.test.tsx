import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderPage } from "../testing/harness";
import { AboutGroup, UpdatesGroup } from "./UpdatesAbout";

afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
});

const shell = (commands: Record<string, () => unknown>) => {
  (window as unknown as { __TAURI__: unknown }).__TAURI__ = {
    core: { invoke: vi.fn(async (name: string) => commands[name]?.()) },
    event: { listen: vi.fn(async () => () => {}) },
  };
};

describe("updates", () => {
  it("says a browser updates with the server", async () => {
    renderPage(<UpdatesGroup />, {
      tools: {
        "settings.get": () => ({
          updates: { checks: true, channel: "stable", policy: "notify", window: { startHour: 2, hours: 2 } },
        }),
      },
    });
    expect(await screen.findByText(/updates with the server/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Check for updates" })).toBeNull();
  });

  const serverStatus = (over: Record<string, unknown> = {}) => ({
    current: "1.2.0",
    channel: "stable",
    checks: "on",
    available: null,
    checkedAt: null,
    checkError: null,
    how: "server",
    howTo: null,
    progress: null,
    ...over,
  });
  const settings = () => ({
    updates: { checks: true, channel: "stable", policy: "notify", window: { startHour: 2, hours: 2 } },
  });

  it("lets an admin in a browser check the server's channel and install the update from here", async () => {
    const asked: unknown[] = [];
    renderPage(<UpdatesGroup />, {
      tools: {
        "settings.get": settings,
        "server.updateStatus": () => serverStatus(),
        "server.checkUpdate": () =>
          serverStatus({
            checkedAt: "2026-11-01T09:00:00Z",
            available: { version: "1.3.0", notes: "- Repair coding agents", publishedAt: null },
          }),
        "server.update": (input) => {
          asked.push(input);
          return serverStatus({ progress: { state: "requested", version: "1.3.0", message: null, at: "x" } });
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Check for updates" }));
    expect(await screen.findByText("TurnPanel 1.3.0 is available")).toBeInTheDocument();
    expect(screen.getByText("Repair coding agents")).toBeInTheDocument();
    expect(screen.getByText(/spaces keep running/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Restart and install" }));
    await vi.waitFor(() => expect(asked).toEqual([{ version: "1.3.0" }]));
  });

  it("shows a server offer once in a browser", async () => {
    const offer = serverStatus({
      checkedAt: "2026-11-01T09:00:00Z",
      available: { version: "1.3.0", notes: "- Repair coding agents", publishedAt: null },
    });
    renderPage(<UpdatesGroup />, {
      tools: { "settings.get": settings, "server.updateStatus": () => offer },
    });
    expect(await screen.findByText("Version 1.3.0 is available")).toBeInTheDocument();
    // The background offer (useAppUpdate) has loaded by now too; it must not draw a second card.
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getAllByText("Version 1.3.0 is available")).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "What's new" })).toHaveLength(1);
  });

  it("says how a server in Docker updates instead of offering to install it", async () => {
    renderPage(<UpdatesGroup />, {
      tools: {
        "settings.get": settings,
        "server.updateStatus": () =>
          serverStatus({
            how: "docker",
            howTo: "This server runs in Docker. Pull the new image to update it.",
            checkedAt: "2026-11-01T09:00:00Z",
            available: { version: "1.3.0", notes: null, publishedAt: null },
          }),
      },
    });
    expect(await screen.findByText(/Pull the new image/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "What's new" })).toBeNull();
  });

  it("shows why an update failed, in the updater's words", async () => {
    renderPage(<UpdatesGroup />, {
      tools: {
        "settings.get": settings,
        "server.updateStatus": () =>
          serverStatus({
            progress: {
              state: "failed",
              version: "1.3.0",
              message: "The tarball didn't match the release.",
              at: "x",
            },
          }),
      },
    });
    expect(await screen.findByText("Updating to 1.3.0 failed")).toBeInTheDocument();
    expect(screen.getByText(/didn't match the release/)).toBeInTheDocument();
  });

  it("checks in the desktop app and offers to install", async () => {
    shell({
      shell_info: () => ({ version: "0.1.0", platform: "macos" }),
      check_for_updates: () => ({ version: "0.2.0", notes: "Faster start." }),
    });
    renderPage(<UpdatesGroup />, {
      tools: {
        "settings.get": () => ({
          updates: { checks: true, channel: "stable", policy: "notify", window: { startHour: 2, hours: 2 } },
        }),
      },
    });
    const user = userEvent.setup();
    expect(await screen.findByText(/Version 0\.1\.0 on macos/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(await screen.findByText("TurnPanel 0.2.0 is available")).toBeInTheDocument();
    expect(screen.getByText("Faster start.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Restart and install" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Later" }));
    await user.click(screen.getByRole("button", { name: "What's new" }));
    expect(screen.getByText("TurnPanel 0.2.0 is available")).toBeInTheDocument();
  });
});

describe("update dialog", () => {
  it("installs through the shell and shows the shell's refusal", async () => {
    shell({
      shell_info: () => ({ version: "0.1.0", platform: "macos" }),
      check_for_updates: () => ({ version: "0.2.0", notes: "- Faster start.\n- Fewer restarts." }),
      install_update: () => {
        throw "The update failed. Nothing was changed.";
      },
    });
    renderPage(<UpdatesGroup />, {
      tools: {
        "settings.get": () => ({
          updates: { checks: true, channel: "stable", policy: "notify", window: { startHour: 2, hours: 2 } },
        }),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Check for updates" }));
    expect(await screen.findByText("Fewer restarts.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Restart and install" }));
    expect(await screen.findByText("The update failed. Nothing was changed.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Restart and install" })).toBeEnabled();
  });
});

describe("about", () => {
  it("shows the notices file when the build ships one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("# Notices\n\nleft-pad MIT", {
            status: 200,
            headers: { "content-type": "text/markdown" },
          }),
      ),
    );
    render(<AboutGroup />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Show notices" }));
    expect(await screen.findByLabelText("Third-party notices")).toHaveTextContent("left-pad MIT");
  });

  it("explains when the build has no notices file", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } }),
      ),
    );
    render(<AboutGroup />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Show notices" }));
    expect(await screen.findByText(/doesn't include the notices file/)).toBeInTheDocument();
  });
});

describe("combined updates", () => {
  const run = {
    id: "combined-1",
    state: "image",
    version: "2.1.0",
    imageVersion: "base-2030.1.2",
    previousImage: "base-2030.1.1",
    spaceId: "spc_database",
    message: null,
    at: "2030-01-01T00:00:00Z",
  };
  const status = {
    current: "2.1.0",
    channel: "stable",
    checks: "on",
    available: null,
    checkedAt: null,
    checkError: null,
    how: "server",
    howTo: null,
    progress: null,
  };

  it("starts one server/image/space run from the selected space and shows the ongoing step", async () => {
    const asked: unknown[] = [];
    let combined: unknown = null;
    renderPage(<UpdatesGroup />, {
      tools: {
        "settings.get": () => ({ updates: { checks: true } }),
        "server.updateStatus": () => ({ ...status, combined }),
        "spaces.list": () => ({
          items: [{ id: "spc_database", name: "Database", kind: "regular", sandbox: "container" }],
        }),
        "server.updateSpace": (input) => {
          asked.push(input);
          combined = run;
          return run;
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("combobox", { name: "Space to update" }));
    await user.click(await screen.findByRole("option", { name: "Database" }));
    await user.click(screen.getByRole("button", { name: "Update TurnPanel and space" }));
    expect(await screen.findByText("Combined update: image")).toBeInTheDocument();
    expect(asked).toEqual([{ spaceId: "spc_database" }]);
    expect(screen.getByRole("button", { name: "Update TurnPanel and space" })).toBeDisabled();
  });

  it("shows a durable failure after reconnect with its recovery instructions", async () => {
    renderPage(<UpdatesGroup />, {
      tools: {
        "settings.get": () => ({ updates: { checks: true } }),
        "server.updateStatus": () => ({
          ...status,
          combined: {
            ...run,
            state: "failed",
            message: "Download unavailable. Retry when the image is published.",
          },
        }),
        "spaces.list": () => ({ items: [] }),
      },
    });
    expect(await screen.findByText(/Retry when the image is published/)).toBeInTheDocument();
    expect(screen.getByText("Combined update: failed")).toBeInTheDocument();
  });
});
