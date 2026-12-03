import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Me } from "../auth/session";
import { renderPage } from "../testing/harness";
import { WorkspaceMenu } from "./WorkspaceMenu";

const me = (role: Me["role"]): Me => ({
  id: "usr_1",
  name: "Sam Rivera",
  email: "sam@example.test",
  role,
  image: null,
});

const account = (connected: boolean) => ({
  connected,
  email: connected ? "sam@example.org" : null,
  plan: connected ? "Pro" : null,
  addon: { available: true, reason: null },
  features: {},
});

const tunnel = (over: Record<string, unknown> = {}) => ({
  enabled: false,
  available: true,
  reason: null,
  state: "off",
  address: null,
  lastError: null,
  graceNote: null,
  ...over,
});

async function open(role: Me["role"], tools: Record<string, () => unknown>) {
  renderPage(<WorkspaceMenu me={me(role)} expanded onSignOut={vi.fn()} />, {
    me: { id: "usr_1", role },
    tools,
  });
  await userEvent.setup().click(screen.getByRole("button", { name: /Organization menu/ }));
  return screen.findByRole("menu");
}

describe("the organization menu", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("hides the tour in the mobile layout and shows it again at 768px", async () => {
    let width = 390;
    const listeners = new Set<() => void>();
    vi.stubGlobal("matchMedia", (query: string) => ({
      get matches() {
        return query.includes("max-width") && width < 768;
      },
      media: query,
      addEventListener(_event: string, listener: () => void) {
        listeners.add(listener);
      },
      removeEventListener(_event: string, listener: () => void) {
        listeners.delete(listener);
      },
    }));
    const menu = await open("member", {});
    expect(within(menu).queryByRole("menuitem", { name: "Take the tour" })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: "Settings" })).toBeInTheDocument();
    act(() => {
      width = 768;
      for (const listener of listeners) listener();
    });
    expect(within(menu).getByRole("menuitem", { name: "Take the tour" })).toBeInTheDocument();
  });

  it.each(["Sam Rivera", ""])("shows a personal identity without an email, name %j", async (name) => {
    renderPage(<WorkspaceMenu me={{ ...me("owner"), name, email: null }} expanded />, {
      tools: { "account.get": () => account(true), "tunnel.status": () => tunnel() },
    });
    await userEvent.setup().click(screen.getByRole("button", { name: /Organization menu/ }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: name || "You" })).toHaveAttribute(
      "href",
      "/people/usr_1",
    );
    expect(menu.textContent).not.toContain("sam@example.test");
    expect(document.body.textContent).not.toContain("personal.invalid");
  });

  it("keeps the real email in a server identity header", async () => {
    const menu = await open("member", {});
    expect(within(menu).getByText("sam@example.test")).toBeInTheDocument();
  });

  it("shows the update label and nightly version together", async () => {
    const menu = await open("owner", {
      "server.updateStatus": () => ({
        how: "server",
        available: { version: "0.0.0-nightly.55", notes: null },
        current: "0.0.0-nightly.54",
        channel: "nightly",
      }),
      "account.get": () => account(false),
      "tunnel.status": () => tunnel(),
    });
    expect(
      await within(menu).findByRole("menuitem", { name: /Update available.*0.0.0-nightly.55/ }),
    ).toHaveAttribute("href", "/settings/updates");
  });

  it("links to the TurnPanel account, and on a Cloud computer to managing it, on TurnPanel's website", async () => {
    const menu = await open("owner", {
      "account.get": () => account(true),
      "tunnel.status": () => tunnel(),
      "people.turnpanelLink": () => ({
        linked: true,
        email: "sam@example.org",
        name: "Sam Rivera",
        linkedAt: "2026-11-12T00:00:00Z",
        pages: {
          account: "https://turnpanel.example/account",
          computer: "https://turnpanel.example/account/computers/cmp_fictional",
        },
      }),
    });
    const computer = await within(menu).findByRole("menuitem", { name: /Manage this computer/ });
    expect(computer).toHaveAttribute("href", "https://turnpanel.example/account/computers/cmp_fictional");
    expect(computer).toHaveAttribute("target", "_blank");
    expect(
      within(menu).getByRole("menuitem", { name: /TurnPanel account.*opens TurnPanel.s website/ }),
    ).toHaveAttribute("href", "https://turnpanel.example/account");
  });

  it("offers no TurnPanel website pages without a linked account", async () => {
    const unlinked = await open("member", {
      "people.turnpanelLink": () => ({ linked: false, email: null, name: null, linkedAt: null }),
    });
    await within(unlinked).findByRole("menuitem", { name: "Profile" });
    expect(within(unlinked).queryByRole("menuitem", { name: /TurnPanel account/ })).toBeNull();
  });

  it("offers the account page but not the computer's to someone else", async () => {
    const member = await open("member", {
      "people.turnpanelLink": () => ({
        linked: true,
        email: "priya@example.org",
        name: "Priya Shah",
        linkedAt: "2026-11-12T00:00:00Z",
        pages: { account: "https://turnpanel.example/account", computer: null },
      }),
    });
    expect(await within(member).findByRole("menuitem", { name: /TurnPanel account/ })).toBeInTheDocument();
    expect(within(member).queryByRole("menuitem", { name: /Manage this computer/ })).toBeNull();
  });

  it("shows the account and tunnel lines to an admin, as links into Settings", async () => {
    const menu = await open("owner", {
      "account.get": () => account(true),
      "tunnel.status": () =>
        tunnel({ enabled: true, state: "connected", address: "studio.tunnel.example.test" }),
    });
    const accountLine = await within(menu).findByRole("menuitem", {
      name: /TurnPanel account.*Connected, Pro/,
    });
    expect(accountLine).toHaveAttribute("href", "/settings/account");
    const tunnelLine = await within(menu).findByRole("menuitem", {
      name: /Tunnel.*studio\.tunnel\.example\.test/,
    });
    expect(tunnelLine).toHaveAttribute("href", "/settings/remote");
    for (const name of ["Profile", "Settings", "Activity across spaces", "Take the tour", "Sign out"])
      expect(within(menu).getByRole("menuitem", { name })).toBeInTheDocument();
  });

  it("offers Connect when there is no account, and says the tunnel is off", async () => {
    const menu = await open("admin", {
      "account.get": () => account(false),
      "tunnel.status": () => tunnel(),
    });
    expect(await within(menu).findByRole("menuitem", { name: /Not connected.*Connect/ })).toBeInTheDocument();
    expect(await within(menu).findByRole("menuitem", { name: /Tunnel.*Off/ })).toBeInTheDocument();
  });

  it("leaves the status lines out for a member", async () => {
    const menu = await open("member", {});
    expect(within(menu).getByRole("menuitem", { name: "Settings" })).toHaveAttribute("href", "/settings");
    expect(within(menu).queryByRole("menuitem", { name: /TurnPanel account/ })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: /Tunnel/ })).toBeNull();
  });
});
