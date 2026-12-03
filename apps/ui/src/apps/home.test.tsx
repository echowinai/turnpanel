import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { createMemoryRouter, RouterProvider } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider, createQueryClient } from "../api/hooks";
import { TipProvider } from "../design/tip";
import { MotionProvider } from "../motion";
import { routes } from "../routes";
import { forgetPlace } from "../spaces/resume";
import { fieldNotes, marketing, owner } from "../testing/fixtures";
import { usableHomeApp } from "./home";

const budget = {
  id: "app_budget",
  name: "Budget tracker",
  description: "Spend per campaign",
  version: "1",
  status: "installed" as const,
  enabled: true,
  capabilities: [],
  views: [],
  problem: null,
};

/** The server's side: each space's Home app for the one person signed in. */
let homes: Record<string, string | null>;

function setup(path = `/spaces/${fieldNotes.id}/jobs`, opens = true) {
  const person = { ...owner, shortId: "sam", createdAt: "2026-10-01T09:00:00.000Z", removedAt: null };
  const callTool = vi.fn(async (name: string, input: unknown, ctx: { space?: string } = {}) => {
    if (name === "preferences.get")
      return { walkthroughVersion: 999, expandEdits: false, prefillSuggestions: true };
    if (name === "people.me") return { person, caller: "session" };
    if (name === "spaces.list") return { items: [marketing, fieldNotes] };
    if (name === "jobs.list" || name === "jobs.recent") return { next: null, items: [] };
    if (name === "apps.list") return { items: [budget] };
    if (name === "apps.home") return { appId: homes[ctx.space ?? ""] ?? null };
    if (name === "apps.setHome") {
      const { appId } = input as { appId: string | null };
      homes[ctx.space ?? ""] = appId;
      return { appId };
    }
    throw new ApiError("not_found", `unexpected tool ${name}`);
  });
  const client = {
    // Opening an app's session: left pending (the frame keeps loading), or refused when it can't load.
    postJson: vi.fn(() =>
      opens ? new Promise(() => {}) : Promise.reject(new ApiError("internal", "The build is missing.")),
    ),
    getJson: vi.fn(async () => {
      throw new ApiError("unavailable", "no list");
    }),
    callTool,
  } as unknown as ApiClient;
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const queryClient = createQueryClient(() => {});
  queryClient.setDefaultOptions({ queries: { retry: false } });
  render(
    <MotionProvider>
      <ApiProvider client={client}>
        <QueryClientProvider client={queryClient}>
          <TipProvider>
            <RouterProvider router={router} />
          </TipProvider>
        </QueryClientProvider>
      </ApiProvider>
    </MotionProvider>,
  );
  return { router, callTool };
}

const appRow = async (name: RegExp) => {
  const panel = await screen.findByRole("navigation", { name: "Field notes panel" });
  return within(panel).findByRole("link", { name });
};

describe("the Home app", () => {
  beforeEach(() => {
    window.localStorage.clear();
    homes = {};
  });

  it("is set from an app's right-click menu, marked in the list, and opens when the space does", async () => {
    const { router, callTool } = setup();
    fireEvent.contextMenu(await appRow(/^Budget tracker$/));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Set as Home app" }));
    expect(callTool).toHaveBeenCalledWith("apps.setHome", { appId: "app_budget" }, { space: fieldNotes.id });
    const marked = await appRow(/^Budget tracker, Home app$/);
    expect(marked.querySelector("[data-row-badge]")).toHaveAttribute("title", "Home app");

    // Where the person left off comes first (screens.md section 2, "Coming back"): with nothing to resume, Home.
    forgetPlace(owner.id, fieldNotes.id);
    await router.navigate(`/spaces/${fieldNotes.id}`);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/apps/app_budget`),
    );
  });

  it("is removed from the same menu, and the space opens the new job page again", async () => {
    homes[fieldNotes.id] = "app_budget";
    const { router, callTool } = setup(`/spaces/${fieldNotes.id}`);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/apps/app_budget`),
    );
    fireEvent.contextMenu(await appRow(/^Budget tracker, Home app$/));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Remove as Home app" }));
    expect(callTool).toHaveBeenCalledWith("apps.setHome", { appId: null }, { space: fieldNotes.id });
    await appRow(/^Budget tracker$/);

    forgetPlace(owner.id, fieldNotes.id);
    await router.navigate(`/spaces/${fieldNotes.id}`);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/jobs`));
  });

  it("opens from a long press on touch, which has no right click", async () => {
    setup();
    const row = await appRow(/^Budget tracker$/);
    fireEvent.touchStart(row, { touches: [{ clientX: 40, clientY: 40 }] });
    await new Promise((r) => setTimeout(r, 500));
    // A real finger lifting sends pointerup as well as touchend; the menu takes taps once it has lifted.
    fireEvent.pointerUp(row);
    fireEvent.touchEnd(row);
    const menu = await screen.findByRole("menu", { name: "App actions" });
    await waitFor(() => expect(menu).toHaveStyle({ pointerEvents: "auto" }));
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Set as Home app" }));
    await appRow(/^Budget tracker, Home app$/);
  });

  it("is each space's own: another space still opens its new job page", async () => {
    homes[fieldNotes.id] = "app_budget";
    const { router } = setup(`/spaces/${marketing.id}`);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs`));
  });

  it("falls back to the new job page when the app was uninstalled", async () => {
    homes[fieldNotes.id] = "app_gone";
    const { router } = setup(`/spaces/${fieldNotes.id}`);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/jobs`));
  });
});

describe("a Home app that can't load", () => {
  beforeEach(() => {
    window.localStorage.clear();
    homes = { [fieldNotes.id]: "app_budget" };
  });

  it("gives way to the new job page when opened as the Home app", async () => {
    const { router } = setup(`/spaces/${fieldNotes.id}`, false);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/jobs`));
  });

  it("shows its error as usual when opened from its own row", async () => {
    const { router } = setup(`/spaces/${fieldNotes.id}/apps/app_budget`, false);
    expect(await screen.findByText(/This app didn't open/)).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/apps/app_budget`);
  });
});

describe("usableHomeApp", () => {
  it("keeps only an installed app that is on and has no problem", () => {
    expect(usableHomeApp("app_budget", [budget])).toBe("app_budget");
    expect(usableHomeApp(null, [budget])).toBeNull();
    expect(usableHomeApp("app_gone", [budget])).toBeNull();
    expect(usableHomeApp("app_budget", [{ ...budget, enabled: false }])).toBeNull();
    expect(usableHomeApp("app_budget", [{ ...budget, status: "draft" }])).toBeNull();
    expect(usableHomeApp("app_budget", [{ ...budget, problem: "The manifest is broken." }])).toBeNull();
  });
});
