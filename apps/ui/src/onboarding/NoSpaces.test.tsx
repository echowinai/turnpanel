import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Outlet } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { Home } from "../shell/Shell";
import { renderPage, type ToolHandler } from "../testing/harness";

/** `/` with no space (screens.md section 2): setup for an admin who hasn't finished it, whom to ask for anyone else. */
function home(role: "owner" | "member", onboarding: { finishedAt: string | null }) {
  const tools: Record<string, ToolHandler> = {
    "onboarding.get": () => ({
      steps: {},
      finishedAt: onboarding.finishedAt,
      canSetUp: role === "owner",
      contact: { name: "Ada Example" },
    }),
  };
  return renderPage(<p />, {
    me: { id: "usr_1", role, name: "Lee Example" },
    path: "/",
    tools,
    routes: [
      {
        element: <Outlet context={{ spaces: [] }} />,
        children: [
          { path: "/", element: <Home /> },
          { path: "/setup", element: <p>Setup wizard</p> },
        ],
      },
    ],
  });
}

describe("no spaces yet", () => {
  it("takes an owner who hasn't set up yet straight into setup", async () => {
    const { router } = home("owner", { finishedAt: null });
    expect(await screen.findByText("Setup wizard")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/setup");
  });

  it("offers setup again to an owner who finished it without a space", async () => {
    home("owner", { finishedAt: "2026-11-17T09:00:00.000Z" });
    expect(await screen.findByRole("heading", { name: "Make your first space" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open setup" })).toHaveAttribute("href", "/setup");
  });

  it("tells a member whom to ask, with their email to copy, and no placeholder copy", async () => {
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText: write }, configurable: true });
    home("member", { finishedAt: null });
    expect(
      await screen.findByText(/You haven't been added to a space yet\. Ask Ada Example to add you\./),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Coming in this build/i)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Copy my email" }));
    await waitFor(() => expect(write).toHaveBeenCalledWith("sam@example.test"));
  });
});
