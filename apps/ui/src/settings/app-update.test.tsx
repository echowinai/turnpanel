import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderPage } from "../testing/harness";
import { UpdateAvailableCard, useSetAppUpdate, versionLabel } from "./app-update";

afterEach(() => {
  delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
});

const shell = (commands: Record<string, () => unknown>) => {
  const invoke = vi.fn(async (name: string) => commands[name]?.());
  (window as unknown as { __TAURI__: unknown }).__TAURI__ = {
    core: { invoke },
    event: { listen: vi.fn(async () => () => {}) },
  };
  return invoke;
};

const settings = (checks: boolean) => ({
  "settings.get": () => ({
    updates: { checks, channel: "nightly", policy: "notify", window: { startHour: 2, hours: 2 } },
  }),
});

describe("update available card", () => {
  it("appears on its own when the shell offers a version, names it and the running one, and opens the update dialog", async () => {
    shell({
      shell_info: () => ({ version: "0.0.0-nightly.41", platform: "macos" }),
      check_for_updates: () => ({ version: "0.0.0-nightly.42", notes: "Faster start." }),
    });
    renderPage(<UpdateAvailableCard />, { tools: settings(true) });
    const card = await screen.findByRole("region", { name: "Update available" });
    expect(within(card).getByText("v0.0.0-nightly.42")).toBeInTheDocument();
    expect(await within(card).findByText(/you're on v0\.0\.0-nightly\.41/)).toBeInTheDocument();
    await userEvent.setup().click(within(card).getByRole("button", { name: "Update" }));
    expect(await screen.findByText("TurnPanel 0.0.0-nightly.42 is available")).toBeInTheDocument();
  });

  it("checks and installs from Personal's saved beta channel", async () => {
    const invoke = shell({ check_for_updates: () => ({ version: "0.0.1-beta.42", notes: null }) });
    renderPage(<UpdateAvailableCard />, {
      tools: {
        "settings.get": () => ({ variant: "personal", updates: { checks: true, channel: "beta" } }),
      },
    });
    const user = userEvent.setup();
    const card = await screen.findByRole("region", { name: "Update available" });
    expect(invoke).toHaveBeenCalledWith("check_for_updates", { channel: "beta" });
    await user.click(within(card).getByRole("button", { name: "Update" }));
    await user.click(screen.getByRole("button", { name: "Restart and install" }));
    expect(invoke).toHaveBeenCalledWith("install_update", { channel: "beta" });
  });

  it("stays away once dismissed, and comes back when a different version is offered", async () => {
    shell({ check_for_updates: () => ({ version: "1.4.2", notes: null }) });
    let offer: ReturnType<typeof useSetAppUpdate> = () => {};
    function Page() {
      offer = useSetAppUpdate();
      return <UpdateAvailableCard />;
    }
    renderPage(<Page />, { tools: settings(true) });
    const user = userEvent.setup();
    const card = await screen.findByRole("region", { name: "Update available" });
    expect(within(card).getByText("v1.4.2")).toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: "Dismiss update notice" }));
    expect(screen.queryByRole("region", { name: "Update available" })).toBeNull();
    act(() => void offer({ version: "1.4.3", notes: null }));
    const again = await screen.findByRole("region", { name: "Update available" });
    expect(within(again).getByText("v1.4.3")).toBeInTheDocument();
  });

  it("offers an admin in a browser the server's own update", async () => {
    renderPage(<UpdateAvailableCard />, {
      tools: {
        ...settings(true),
        "server.updateStatus": () => ({
          how: "server",
          current: "1.4.1",
          channel: "stable",
          available: { version: "1.4.2", notes: null },
        }),
      },
    });
    const card = await screen.findByRole("region", { name: "Update available" });
    expect(within(card).getByText("v1.4.2")).toBeInTheDocument();
    expect(within(card).getByText(/you're on v1\.4\.1/)).toBeInTheDocument();
  });

  it("shows nothing when the shell is up to date or its check fails", async () => {
    shell({
      check_for_updates: () => {
        throw "Updates aren't set up in this build.";
      },
    });
    renderPage(<UpdateAvailableCard />, { tools: settings(true) });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("region", { name: "Update available" })).toBeNull();
  });

  it("never asks the shell while the organization has update checks off", async () => {
    const invoke = shell({ check_for_updates: () => ({ version: "9.0.0", notes: null }) });
    renderPage(<UpdateAvailableCard />, { tools: settings(false) });
    await new Promise((r) => setTimeout(r, 20));
    expect(invoke).not.toHaveBeenCalledWith("check_for_updates");
    expect(screen.queryByRole("region", { name: "Update available" })).toBeNull();
  });

  it("never asks the shell in air-gapped mode, even when update checks are enabled", async () => {
    const invoke = shell({ check_for_updates: () => ({ version: "9.0.0", notes: null }) });
    renderPage(<UpdateAvailableCard />, {
      tools: {
        "settings.get": () => ({ airGap: true, updates: { checks: true, channel: "nightly" } }),
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(invoke).not.toHaveBeenCalledWith("check_for_updates");
    expect(screen.queryByRole("region", { name: "Update available" })).toBeNull();
  });

  it("shows nothing in a browser", async () => {
    renderPage(<UpdateAvailableCard />, { tools: settings(true) });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("region", { name: "Update available" })).toBeNull();
  });
});

describe("versionLabel", () => {
  it("prefixes a bare version with v and leaves one that has it", () => {
    expect(versionLabel("1.4.2")).toBe("v1.4.2");
    expect(versionLabel("v1.4.2")).toBe("v1.4.2");
  });
});
