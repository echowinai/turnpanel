import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "./api/client";
import { ApiProvider, createQueryClient } from "./api/hooks";
import { TipProvider } from "./design/tip";
import { MotionProvider } from "./motion";
import { routes } from "./routes";
import { fieldNotes, makeJob, marketing, owner } from "./testing/fixtures";

function setup(path: string, overrides: Partial<ApiClient> = {}) {
  // A window wide enough for the panel to sit beside the sheet.
  window.matchMedia = ((query: string) => ({
    matches: !query.includes("max-width"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  const person = {
    ...owner,
    role: "owner",
    shortId: "sam",
    createdAt: "2026-10-01T09:00:00.000Z",
    removedAt: null,
  };
  const client = {
    postJson: vi.fn(async (path: string) => {
      // Not Personal: nobody is let in without signing in.
      if (path === "/api/v1/personal/session") throw new ApiError("not_found", "Not found.");
      return {};
    }),
    callTool: vi.fn(async (name: string) => {
      if (name === "people.me") return { person, caller: "session" };
      if (name === "spaces.list") return { items: [marketing, fieldNotes] };
      if (name === "jobs.list") {
        return {
          next: null,
          items: [
            makeJob({ id: "job_old", title: "Tidy the brand folder", updatedAt: "2026-10-01T09:00:00.000Z" }),
            makeJob({ id: "job_wait", title: "Pick the launch date", status: "waiting" }),
          ],
        };
      }
      if (name === "jobs.recent") return { next: null, items: [] };
      if (name === "memory.list") return { items: [], archivedCount: 0, folder: "/space/memory" };
      if (name === "memory.settings.get") return { inject: true, pastJobSearch: true, curator: true };
      throw new Error(`unexpected tool ${name}`);
    }),
    ...overrides,
  } as unknown as ApiClient;
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const queryClient = createQueryClient(() => void router.navigate("/sign-in"));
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
  return { client, router };
}

describe("the app", () => {
  it("sends an older integration notice's address to the space's integrations", async () => {
    const { router } = setup(`/spaces/${marketing.id}/tools`);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/settings/integrations`),
    );
  });

  it("opens the first space with its panel listing the jobs that need you first", async () => {
    setup("/");
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    await within(panel).findByRole("link", { name: /Pick the launch date/ });
    const links = within(panel)
      .getAllByRole("link")
      .map((l) => l.getAttribute("aria-label") ?? "")
      .filter((t) => /launch date|brand folder/.test(t));
    expect(links[0]).toMatch(/Pick the launch date, needs you/);
    expect(links[1]).toMatch(/Tidy the brand folder/);
  });

  it("opens a section's own page, and says plainly when it has nothing yet", async () => {
    const { router } = setup(`/spaces/${marketing.id}/memory`);
    expect(await screen.findByText(/doesn't remember anything yet/)).toBeInTheDocument();
    await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/memory`));
  });

  it("sends a signed-out visitor to sign-in, and back to where they were after", async () => {
    const { router } = setup("/spaces/spc_marketing/jobs", {
      callTool: vi.fn(async () => {
        throw new ApiError("unauthenticated", "Sign in to continue.");
      }) as never,
    });
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(router.state.location.search).toContain("next=%2Fspaces%2Fspc_marketing%2Fjobs");
  });

  it("sends the person to sign-in when a call answers unauthenticated", async () => {
    setup("/", {
      callTool: vi.fn(async () => {
        throw new ApiError("unauthenticated", "Sign in to continue.");
      }) as never,
    });
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
  });

  it("shows the server's message when sign-in fails", async () => {
    setup("/sign-in", {
      postJson: vi.fn(async () => {
        throw new ApiError("unauthenticated", "Invalid email or password");
      }) as never,
    });
    await userEvent.type(await screen.findByLabelText("Email"), "sam@example.test");
    await userEvent.type(screen.getByLabelText("Password"), "wrong password");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid email or password");
  });

  it("switches space with Alt+2 in a browser", async () => {
    const { router } = setup(`/spaces/${marketing.id}/jobs`);
    await screen.findByRole("navigation", { name: "Marketing panel" });
    await userEvent.keyboard("{Alt>}2{/Alt}");
    await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/jobs`));
  });

  it("runs an action's link once, then drops it from the address", async () => {
    const { router } = setup(`/?action=spaces.new`);
    expect(await screen.findByRole("dialog", { name: /New space/i })).toBeInTheDocument();
    await waitFor(() => expect(router.state.location.search).toBe(""));
  });

  it("opens navigation with Ctrl+P and opens a space by typing its name", async () => {
    const { router } = setup(`/spaces/${marketing.id}/jobs`);
    await screen.findByRole("navigation", { name: "Marketing panel" });
    // Ctrl+P goes to spaces, apps and pages; Ctrl+K searches conversations only (screens.md section 1).
    await userEvent.keyboard("{Control>}p{/Control}");
    await userEvent.type(await screen.findByRole("combobox"), "field{Enter}");
    await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/jobs`));
  });
});
