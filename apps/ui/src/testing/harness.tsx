import { QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { ApiError, type Space } from "@turnpanel/api";
import type { ReactElement } from "react";
import { createMemoryRouter, Outlet, type RouteObject, RouterProvider } from "react-router";
import { vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider, createQueryClient } from "../api/hooks";
import { TipProvider } from "../design/tip";
import { MotionProvider } from "../motion";
import { marketing, owner } from "./fixtures";

export type ToolHandler = (input: unknown, ctx: { space?: string }) => unknown;

/** What every page test needs: a fake API keyed by tool name, the providers, and a space in the outlet. */
export function renderPage(
  ui: ReactElement,
  options: {
    tools?: Record<string, ToolHandler>;
    space?: Space;
    me?: { id: string; role: "owner" | "admin" | "auditor" | "member"; name?: string };
    /** Tool names the server lists for this person; null leaves nothing hidden. */
    visible?: string[] | null;
    getJson?: (path: string) => unknown;
    postJson?: (path: string, body: unknown) => unknown;
    path?: string;
    route?: string;
    /** Calls to `people.me` answer unauthenticated while this returns true (a visit before the session exists). */
    signedOut?: () => boolean;
    /** Real route objects (nested pages) instead of the single `ui` route. */
    routes?: RouteObject[];
  } = {},
) {
  const me = options.me ?? { id: owner.id, role: "owner" as const };
  const person = {
    id: me.id,
    name: me.name ?? "Sam Rivera",
    email: "sam@example.test",
    role: me.role,
    shortId: "sam",
    createdAt: "2026-10-01T09:00:00.000Z",
    removedAt: null,
  };
  const tools = options.tools ?? {};
  const callTool = vi.fn(async (name: string, input: unknown, ctx: { space?: string } = {}) => {
    if (name === "people.me") {
      if (options.signedOut?.()) throw new ApiError("unauthenticated", "Sign in to continue.");
      return { person, caller: "session" };
    }
    const handler = tools[name];
    if (!handler && name === "preferences.get")
      return { expandEdits: false, prefillSuggestions: true, walkthroughVersion: 999 };
    if (!handler) throw new ApiError("not_found", `unexpected tool ${name}`);
    const out = handler(input, ctx);
    if (out instanceof Error) throw out;
    return out;
  });
  const getJson = vi.fn(async (path: string) => {
    if (options.getJson) return options.getJson(path);
    if (path === "/api/v1/tools" && options.visible)
      return { items: options.visible.map((name) => ({ name })) };
    throw new ApiError("unavailable", "no list");
  });
  const postJson = vi.fn(async (path: string, body: unknown) => options.postJson?.(path, body) ?? {});
  const client = { callTool, getJson, postJson } as unknown as ApiClient;
  const space = options.space ?? marketing;
  const route = options.route ?? "/";
  const router = createMemoryRouter(
    options.routes ?? [{ element: <Outlet context={space} />, children: [{ path: route, element: ui }] }],
    { initialEntries: [options.path ?? route] },
  );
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
  return { client, callTool, getJson, postJson, router, queryClient };
}
