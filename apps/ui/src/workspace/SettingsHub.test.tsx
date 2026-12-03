import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Outlet } from "react-router";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { OldWorkspaceAddress, SettingsHub } from "./SettingsHub";

const routes = [
  {
    element: <Outlet context={{ spaces: [] }} />,
    children: [
      { path: "/settings", element: <SettingsHub /> },
      { path: "/settings/:section", element: <SettingsHub /> },
      { path: "/workspace/:page", element: <OldWorkspaceAddress /> },
    ],
  },
];

const tools = {
  "spaces.list": () => ({ items: [{ id: "spc_example", name: "Example" }] }),
  "people.list": () => ({ items: [], invites: [] }),
  "people.invites": () => ({ items: [] }),
  "notifications.settings.get": () => ({}),
  "people.turnpanelLink": () => ({ linked: false, email: null }),
  "harnesses.accounts": () => ({ items: [] }),
  "github.account": () => ({ signedIn: false, login: null, name: null, signedInAt: null, unavailable: null }),
};

const sectionNames = async () => {
  const nav = await screen.findByRole("navigation", { name: "Settings sections" });
  return within(nav)
    .getAllByRole("link")
    .map((l) => l.textContent);
};

describe("Settings", () => {
  it("links from Profile to GitHub on the space Integrations page", async () => {
    renderPage(<div />, { routes, path: "/settings/profile", tools, me: { id: "usr_m", role: "member" } });
    expect(
      await screen.findByRole("link", { name: "Manage GitHub accounts in Integrations" }),
    ).toHaveAttribute("href", "/spaces/spc_example/settings/integrations");
    expect(screen.queryByRole("button", { name: "Sign in to GitHub" })).toBeNull();
  });

  it("lists every section in its group for the owner", async () => {
    renderPage(<div />, { routes, path: "/settings/profile", tools, me: { id: "usr_o", role: "owner" } });
    expect(await sectionNames()).toEqual([
      "Profile",
      "Notifications",
      "Chat",
      "This device",
      "Keyboard shortcuts",
      "Usage",
      "Organization",
      "TurnPanel account",
      "Remote access",
      "Signing in",
      "People",
      "Models",
      "Keys and MCP",
      "Email",
      "Privacy and security",
      "Updates",
      "Backups",
      "Move or import",
      "Resources and cluster",
      "Health and logs",
      "Audit",
    ]);
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    for (const group of ["You", "Shared", "Data", "Admin"])
      expect(within(nav).getByText(group)).toBeInTheDocument();
  });

  it("hides the admin sections from a member", async () => {
    renderPage(<div />, { routes, path: "/settings/profile", tools, me: { id: "usr_m", role: "member" } });
    expect(await sectionNames()).toEqual([
      "Profile",
      "Notifications",
      "Chat",
      "This device",
      "Keyboard shortcuts",
      "Usage",
      "People",
      "Models",
      "Keys and MCP",
      "Updates",
    ]);
    expect(screen.queryByText("Admin")).toBeNull();
  });

  it("shows an auditor Audit and nothing else of the Admin group", async () => {
    renderPage(<div />, { routes, path: "/settings/profile", tools, me: { id: "usr_a", role: "auditor" } });
    const names = await sectionNames();
    expect(names).toContain("Audit");
    expect(names).not.toContain("Health and logs");
    expect(names).not.toContain("TurnPanel account");
  });

  it("sends a member who opens a section they can't see to the first one", async () => {
    const { router } = renderPage(<div />, {
      routes,
      path: "/settings/email",
      tools,
      me: { id: "usr_m", role: "member" },
    });
    await screen.findByRole("heading", { name: "Profile", level: 2 });
    expect(router.state.location.pathname).toBe("/settings/profile");
  });

  it.each([
    ["/workspace/account", "/settings/account"],
    ["/workspace/settings", "/settings/remote"],
    ["/workspace/people", "/settings/people"],
    ["/workspace/device", "/settings/device"],
    ["/workspace/health", "/settings/health"],
    ["/workspace/models?tab=online", "/settings/models"],
  ])("opens %s at its new section", async (from, to) => {
    const { router } = renderPage(<div />, {
      routes,
      path: from,
      tools: { ...tools, "health.checks": () => ({ items: [] }) },
      me: { id: "usr_o", role: "owner" },
    });
    await screen.findByRole("navigation", { name: "Settings sections" });
    expect(router.state.location.pathname).toBe(to);
    if (from.includes("?")) expect(router.state.location.search).toBe("?tab=online");
  });
});

describe("Settings > Chat", () => {
  it("shows edits and writes expanded once the person turns it on, and saves it for them", async () => {
    let saved = { expandEdits: false, prefillSuggestions: true };
    const { callTool } = renderPage(<div />, {
      routes,
      path: "/settings/chat",
      tools: {
        ...tools,
        "preferences.get": () => saved,
        "preferences.set": (input) => {
          saved = { ...saved, ...(input as Partial<typeof saved>) };
          return saved;
        },
      },
      me: { id: "usr_m", role: "member" },
    });
    const toggle = await screen.findByRole("switch", { name: "Show edits and writes expanded" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(callTool).toHaveBeenCalledWith("preferences.set", { expandEdits: true }, expect.anything());
    expect(saved).toEqual({ expandEdits: true, prefillSuggestions: true });
  });

  it("fills in suggested replies by default, and lets the person turn it off", async () => {
    let saved = { expandEdits: false, prefillSuggestions: true };
    const { callTool } = renderPage(<div />, {
      routes,
      path: "/settings/chat",
      tools: {
        ...tools,
        "preferences.get": () => saved,
        "preferences.set": (input) => {
          saved = { ...saved, ...(input as Partial<typeof saved>) };
          return saved;
        },
      },
      me: { id: "usr_m", role: "member" },
    });
    const toggle = await screen.findByRole("switch", { name: "Fill in suggested replies" });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(callTool).toHaveBeenCalledWith(
      "preferences.set",
      { prefillSuggestions: false },
      expect.anything(),
    );
  });
});
