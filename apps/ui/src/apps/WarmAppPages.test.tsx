import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { ApiError, type AppOpen } from "@turnpanel/api";
import { createMemoryRouter, RouterProvider } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider, createQueryClient } from "../api/hooks";
import { TipProvider } from "../design/tip";
import { MotionProvider } from "../motion";
import { routes } from "../routes";
import { fieldNotes, marketing, owner } from "../testing/fixtures";
import { WARM_APP_LIMIT, warmApps } from "./warm";

vi.mock(import("../design/device"), async (original) => ({
  ...(await original()),
  isLowSpecDevice: () => false,
}));

const app = (n: number) => ({
  id: `app_${n}`,
  name: `App ${n}`,
  description: "",
  version: "1",
  status: "installed" as const,
  enabled: true,
  capabilities: [],
  views: [],
  problem: null,
});
const APPS = Array.from({ length: WARM_APP_LIMIT + 2 }, (_, i) => app(i + 1));

function setup(path: string) {
  const person = { ...owner, shortId: "sam", createdAt: "2026-10-01T09:00:00.000Z", removedAt: null };
  const callTool = vi.fn(async (name: string) => {
    if (name === "preferences.get")
      return { walkthroughVersion: 999, expandEdits: false, prefillSuggestions: true };
    if (name === "people.me") return { person, caller: "session" };
    if (name === "spaces.list") return { items: [marketing, fieldNotes] };
    if (name === "jobs.list" || name === "jobs.recent") return { next: null, items: [] };
    if (name === "apps.list") return { items: APPS };
    if (name === "apps.home") return { appId: null };
    if (name === "space.settings.get") return {};
    throw new ApiError("not_found", `unexpected tool ${name}`);
  });
  const postJson = vi.fn(async (path: string): Promise<unknown> => {
    const m = /\/spaces\/([^/]+)\/apps\/([^/]+)\/session$/.exec(path);
    if (!m) return {};
    const [, spaceId, appId] = m as unknown as [string, string, string];
    const open: AppOpen = {
      token: `tp_app_${appId}`,
      openId: `open_${appId}`,
      expiresAt: Date.now() + 3600_000,
      app: { id: appId, name: `Frame ${appId}`, version: "1", views: [] },
      capabilities: [],
      topics: [],
      contentUrl: `/app-content/${spaceId}/${appId}/build1`,
      context: { appId, person: { displayName: "Sam Rivera" }, sdkVersion: "1" },
    };
    return open;
  });
  const client = {
    postJson,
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
  const sessions = (appId: string) =>
    postJson.mock.calls.filter(([p]) => p.endsWith(`/apps/${appId}/session`)).length;
  return { router, sessions };
}

const appPath = (appId: string, spaceId = fieldNotes.id) => `/spaces/${spaceId}/apps/${appId}`;
const frameOf = (appId: string) => screen.queryByTitle(`Frame ${appId}`, { exact: true });
const holderOf = (appId: string) => document.querySelector(`[data-warm-app="${appId}"]`);

describe("app pages kept warm", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("keeps an app's very frame, hidden and out of reach, while the person is elsewhere, and shows it again as it was", async () => {
    const { router, sessions } = setup(appPath("app_1"));
    const frame = await screen.findByTitle("Frame app_1");
    // Something the person typed: it lives in the frame's page, so it survives only if the frame does.
    frame.dataset.typed = "Half a form";
    expect(holderOf("app_1")).not.toHaveAttribute("inert");

    await act(() => router.navigate(`/spaces/${fieldNotes.id}/jobs`));
    expect(frameOf("app_1")).toBe(frame);
    const holder = holderOf("app_1");
    expect(holder).toHaveAttribute("inert");
    expect(holder).toHaveAttribute("aria-hidden", "true");
    expect(holder).toHaveClass("invisible", "absolute");

    // Another space, and back.
    await act(() => router.navigate(`/spaces/${marketing.id}/jobs`));
    expect(frameOf("app_1")).toBe(frame);
    await act(() => router.navigate(appPath("app_1")));
    expect(frameOf("app_1")).toBe(frame);
    expect(frame.dataset.typed).toBe("Half a form");
    expect(holderOf("app_1")).not.toHaveAttribute("inert");
    expect(holderOf("app_1")).not.toHaveClass("invisible");
    expect(sessions("app_1")).toBe(1);
  });

  it("fits the frame below space notices and restores page scrolling on other routes", async () => {
    const { router } = setup(appPath("app_1"));
    await screen.findByTitle("Frame app_1");
    const link = await screen.findByRole("link", { name: "Set up background agent" });
    const notices = link.closest(".overflow-y-auto");
    expect(notices).toHaveClass("max-h-1/2", "shrink-0");
    expect(holderOf("app_1")).toHaveClass("h-full", "min-h-0");
    expect(holderOf("app_1")?.parentElement).toHaveClass("flex-1", "min-h-0");

    await act(() => router.navigate(`/spaces/${fieldNotes.id}/jobs`));
    expect(notices).toHaveClass("contents");
    expect(holderOf("app_1")?.parentElement).toHaveClass("h-full");
  });

  it("switches between apps without reloading either", async () => {
    const { router, sessions } = setup(appPath("app_1"));
    const one = await screen.findByTitle("Frame app_1");
    await act(() => router.navigate(appPath("app_2")));
    const two = await screen.findByTitle("Frame app_2");
    expect(holderOf("app_1")).toHaveAttribute("inert");
    await act(() => router.navigate(appPath("app_1")));
    expect(frameOf("app_1")).toBe(one);
    expect(frameOf("app_2")).toBe(two);
    expect(holderOf("app_2")).toHaveAttribute("inert");
    expect(sessions("app_1")).toBe(1);
    expect(sessions("app_2")).toBe(1);
  });

  it("keeps no more than the limit warm, letting the least recently used go and opening it afresh later", async () => {
    const { router, sessions } = setup(appPath("app_1"));
    await screen.findByTitle("Frame app_1");
    for (const a of APPS.slice(1)) {
      await act(() => router.navigate(appPath(a.id)));
      await screen.findByTitle(`Frame ${a.id}`);
    }
    await waitFor(() => expect(document.querySelectorAll("[data-warm-app]")).toHaveLength(WARM_APP_LIMIT));
    expect(document.querySelectorAll("iframe")).toHaveLength(WARM_APP_LIMIT);
    expect(holderOf("app_1")).toBeNull();
    expect(holderOf("app_2")).toBeNull();
    expect(warmApps.keys()).toHaveLength(WARM_APP_LIMIT);

    await act(() => router.navigate(appPath("app_1")));
    await screen.findByTitle("Frame app_1");
    expect(sessions("app_1")).toBe(2);
    await waitFor(() => expect(document.querySelectorAll("iframe")).toHaveLength(WARM_APP_LIMIT));
  }, 15_000);
});
