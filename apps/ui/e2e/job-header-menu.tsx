/** The real job page with fictional data, for checking job controls and the composer. */
import "../src/index.css";
import "@fontsource/bricolage-grotesque/600.css";
import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import { QueryClientProvider } from "@tanstack/react-query";
import { ApiError, type JobEvent } from "@turnpanel/api";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, Outlet, RouterProvider } from "react-router";
import type { ApiClient } from "../src/api/client";
import { ApiProvider, createQueryClient } from "../src/api/hooks";
import { TipProvider } from "../src/design/tip";
import { Toaster } from "../src/design/toast";
import { JobPage } from "../src/jobs/JobPage";
import { MotionProvider } from "../src/motion";
import { makeJob, makeSpace, owner } from "../src/testing/fixtures";

const space = makeSpace({ id: "spc_alpha", name: "Design studio" });
const job = makeJob({
  id: "job_demo",
  spaceId: space.id,
  title: "Refresh the landing page",
  harness: "claude-code",
  status: "idle",
});
const at = "2026-12-01T10:00:00.000Z";
let seq = 0;
const ev = (kind: JobEvent["kind"], data: unknown) =>
  ({
    id: `evt_${++seq}`,
    jobId: job.id,
    spaceId: space.id,
    seq,
    at,
    turnId: "turn_1",
    kind,
    data,
  }) as JobEvent;
const by = { type: "person", id: owner.id };
const events = [
  ev("message.user", {
    messageId: "u1",
    text: "Tighten the hero copy and fix the button spacing.",
    attachments: [],
  }),
  ev("turn.started", { by, messageId: "u1" }),
  ev("message.assistant", {
    messageId: "a1",
    text: "Done. The hero is shorter and the buttons now share one gap.",
  }),
  ev("usage", { inputTokens: 18_400, outputTokens: 2_100, cachedInputTokens: 12_000 }),
  ev("turn.ended", { outcome: "done" }),
];
const client = {
  getJson: async (path: string) => {
    if (path === "/api/v1/version") return { version: "2.4.0", edition: "community", official: false };
    throw new ApiError("unavailable", "no list");
  },
  postJson: async () => ({}),
  callTool: async (name: string) => {
    if (name === "people.me")
      return {
        person: { ...owner, email: "sam@example.test", role: "owner", shortId: "sam", removedAt: null },
        caller: "session",
      };
    if (name === "preferences.get")
      return { expandEdits: false, prefillSuggestions: true, walkthroughVersion: 999 };
    if (name === "jobs.get") return { job, events, more: false };
    if (name === "jobs.send") return { delivered: "turn" };
    if (name === "jobs.list") return { items: [job], next: null };
    if (name === "spaces.list") return { items: [space] };
    if (name === "harnesses.list") return { items: [] };
    throw new ApiError("not_found", `unexpected tool ${name}`);
  },
} as unknown as ApiClient;

const router = createMemoryRouter(
  [{ element: <Outlet context={space} />, children: [{ path: "/jobs/:jobId", element: <JobPage /> }] }],
  { initialEntries: [`/jobs/${job.id}`] },
);
const queryClient = createQueryClient(() => {});
queryClient.setDefaultOptions({ queries: { retry: false } });
const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <MotionProvider>
      <ApiProvider client={client}>
        <QueryClientProvider client={queryClient}>
          <TipProvider>
            <main className="fixed inset-0 flex flex-col overflow-auto bg-frame text-ink">
              <RouterProvider router={router} />
            </main>
            <Toaster />
          </TipProvider>
        </QueryClientProvider>
      </ApiProvider>
    </MotionProvider>,
  );
