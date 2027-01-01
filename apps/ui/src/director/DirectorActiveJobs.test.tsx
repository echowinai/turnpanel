import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { ApiError, type DirectorStatus, type DirectorWorkItem, directorTools } from "@turnpanel/api";
import type { ReactNode } from "react";
import { createMemoryRouter, MemoryRouter, Outlet, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider, createQueryClient, StreamProvider } from "../api/hooks";
import { type SocketLike, StreamClient } from "../api/stream";
import { TipProvider } from "../design/tip";
import type { JobEmbed } from "../jobs/JobPage";
import { MotionProvider } from "../motion";
import { makeSpace, owner } from "../testing/fixtures";
import { DirectorActiveJobs, ENDED_MS } from "./DirectorActiveJobs";
import { DirectorPage } from "./DirectorPage";
import { useDirectorLive } from "./useDirector";

vi.mock("./lazy-job-view", () => ({
  lazyJobView: ({ embed }: { embed: JobEmbed }) => <div data-testid="chat">{embed.pinned}</div>,
}));

const orchard: DirectorWorkItem = {
  jobId: "job_orchard",
  spaceId: "spc_garden",
  spaceName: "Garden Studio",
  title: "Review the orchard plan",
  status: "running",
  harness: "codex",
  model: null,
  background: false,
  createdAt: "2026-12-01T09:00:00Z",
  updatedAt: "2026-12-01T09:00:00Z",
  waiting: [],
  lastMessage: null,
};
const item = (over: Partial<DirectorWorkItem> = {}): DirectorWorkItem => ({ ...orchard, ...over });
const asks = (kind: DirectorWorkItem["waiting"][number]["kind"], text = "Which pump?") => ({
  jobId: orchard.jobId,
  requestId: `req_${kind}`,
  kind,
  text,
});

const region = () => screen.queryByRole("region", { name: /^Jobs .* is working on$/ });
const names = () =>
  screen
    .queryAllByRole("link")
    .filter((l) => region()?.contains(l))
    .map((l) => l.getAttribute("aria-label"));

beforeEach(() => {
  vi.useFakeTimers();
  window.sessionStorage.clear();
});
afterEach(() => vi.useRealTimers());

describe("the jobs pinned in Director's chat", () => {
  function setup(first: DirectorWorkItem[] | undefined) {
    const garden = makeSpace({ id: "spc_garden", name: "Garden Studio", icon: "🌿" });
    const ui = (items: DirectorWorkItem[] | undefined) => (
      <MemoryRouter>
        <DirectorActiveJobs items={items} spaces={[garden]} name="Juniper" />
      </MemoryRouter>
    );
    const { rerender } = render(ui(first));
    return (items: DirectorWorkItem[] | undefined) => rerender(ui(items));
  }

  it("shows nothing while loading, with no jobs, or for jobs that were already over", () => {
    const update = setup(undefined);
    expect(region()).toBeNull();
    update([]);
    expect(region()).toBeNull();
    update([
      item({ jobId: "job_a", status: "idle" }),
      item({ jobId: "job_b", status: "failed" }),
      item({ jobId: "job_c", status: "stopped" }),
    ]);
    expect(region()).toBeNull();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("links a job by title, space and state, through starting, running, waiting and background work", () => {
    const update = setup([item({ status: "queued" })]);
    expect(screen.getByRole("region", { name: "Jobs Juniper is working on" })).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Review the orchard plan, 🌿 Garden Studio, Queued" });
    expect(link).toHaveAttribute("href", "/spaces/spc_garden/jobs/job_orchard");
    const states: [Partial<DirectorWorkItem>, string][] = [
      [{ status: "starting" }, "Starting"],
      [{ status: "running" }, "Running"],
      [{ status: "waiting", waiting: [asks("approval")] }, "Waiting: approval"],
      [{ status: "waiting", waiting: [asks("question")] }, "Waiting: question"],
      [{ status: "waiting", waiting: [asks("worker_need")] }, "Waiting: prerequisite"],
      [{ status: "waiting", waiting: [asks("approval"), asks("question")] }, "Waiting: 2 requests"],
      [{ status: "paused_usage_limit" }, "Paused: usage limit"],
      [{ status: "idle", background: true }, "Waiting in background"],
    ];
    for (const [over, word] of states) {
      update([item(over)]);
      expect(names()).toEqual([`Review the orchard plan, 🌿 Garden Studio, ${word}`]);
      expect(within(link).getByText(word)).toBeVisible();
    }
    // One row throughout, so focus and the pointer stay on it.
    expect(screen.getByRole("link")).toBe(link);
  });

  it("says how a job ended, then lets it go", () => {
    const update = setup([item(), item({ jobId: "job_pump", title: "Order the pump" })]);
    const row = screen.getByRole("link", { name: /orchard plan/ });
    update([item({ status: "idle" }), item({ jobId: "job_pump", title: "Order the pump" })]);
    expect(screen.getByRole("link", { name: /orchard plan.*, Done$/ })).toBe(row);
    expect(screen.getByRole("status")).toHaveTextContent("Review the orchard plan: Done. 1 job in progress.");
    act(() => vi.advanceTimersByTime(ENDED_MS / 2));
    update([
      item({ status: "idle" }),
      item({ jobId: "job_pump", title: "Order the pump", status: "failed" }),
    ]);
    expect(names()).toHaveLength(2);
    // Each leaves in its own time.
    act(() => vi.advanceTimersByTime(ENDED_MS / 2));
    expect(names()).toEqual(["Order the pump, 🌿 Garden Studio, Failed"]);
    act(() => vi.advanceTimersByTime(ENDED_MS / 2));
    expect(region()).toBeNull();
    // A later refresh doesn't bring them back.
    update([item({ status: "idle", updatedAt: "2026-12-01T10:00:00Z" })]);
    expect(region()).toBeNull();
  });

  it("drops an archived or unreachable job at once, and keeps one that starts again", () => {
    const update = setup([item()]);
    update([item({ status: "idle" })]);
    update([item()]);
    act(() => vi.advanceTimersByTime(ENDED_MS * 2));
    expect(names()).toEqual(["Review the orchard plan, 🌿 Garden Studio, Running"]);
    update([]);
    expect(region()).toBeNull();
  });

  it("puts waiting jobs first, folds a long list and doesn't reorder on activity", () => {
    const job = (n: number, over: Partial<DirectorWorkItem> = {}) =>
      item({ jobId: `job_${n}`, title: `Job ${n}`, createdAt: `2026-12-01T09:0${n}:00Z`, ...over });
    const titles = () => names().map((n) => n?.split(",")[0]);
    const update = setup([job(1), job(2), job(3)]);
    expect(titles()).toEqual(["Job 3", "Job 2", "Job 1"]);
    expect(screen.queryByRole("button")).toBeNull();

    update([job(1, { updatedAt: "2026-12-01T11:00:00Z" }), job(2), job(3)]);
    expect(titles()).toEqual(["Job 3", "Job 2", "Job 1"]);

    const waits = { status: "waiting" as const, waiting: [asks("approval")] };
    update([job(1, waits), job(2, waits), job(3, waits), job(4), job(5)]);
    expect(titles()).toEqual(["Job 3", "Job 2"]);
    expect(screen.getByRole("status")).toHaveTextContent("5 jobs in progress, 3 waiting.");
    const more = screen.getByRole("button", { name: "3 more jobs, 1 waiting" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(more);
    expect(titles()).toEqual(["Job 3", "Job 2", "Job 1", "Job 5", "Job 4"]);
    fireEvent.click(screen.getByRole("button", { name: "Show fewer jobs", expanded: true }));
    expect(titles()).toEqual(["Job 3", "Job 2"]);
  });

  it("keeps what a job said or asks out of the chat", () => {
    setup([
      item({
        status: "waiting",
        waiting: [asks("approval", "Run a command. command: cat private-notes.txt")],
        lastMessage: "The gate code is on the private page.",
      }),
    ]);
    expect(document.body).not.toHaveTextContent(/private|command|gate code/);
    expect(document.body.innerHTML).not.toMatch(/private|gate code/);
  });
});

describe("live, in the Director page", () => {
  const status: DirectorStatus = {
    available: true,
    enabled: true,
    setUp: true,
    name: "Director",
    state: "idle",
    spaceId: "spc_director",
    jobId: "job_director",
    harness: "codex",
    model: null,
    modelOptions: {},
    permissionMode: "ask",
    budget: { capUsd: null, spentUsd: 0, periodStart: "2026-12-01T00:00:00Z" },
    heartbeatMinutes: 60,
    answerAfterMinutes: 10,
    attention: 0,
  };

  class Socket implements SocketLike {
    readyState = 0;
    onopen: SocketLike["onopen"] = null;
    onmessage: SocketLike["onmessage"] = null;
    onclose: SocketLike["onclose"] = null;
    onerror: SocketLike["onerror"] = null;
    sent: { op: string; id: string; topic?: string }[] = [];
    send(data: string | Uint8Array) {
      this.sent.push(JSON.parse(String(data)));
    }
    close() {}
    accept() {
      this.readyState = 1;
      this.onopen?.({});
    }
    drop() {
      this.readyState = 3;
      this.onclose?.({});
    }
    changed() {
      const sub = this.sent.find((f) => f.topic === `director:${owner.id}`)?.id;
      this.onmessage?.({ data: JSON.stringify({ op: "event", sub, event: { type: "director.changed" } }) });
    }
  }

  const settle = (ms = 400) => act(() => vi.advanceTimersByTimeAsync(ms));

  async function open(server: { items: DirectorWorkItem[]; status?: Partial<DirectorStatus> }) {
    const sockets: Socket[] = [];
    const stream = new StreamClient({
      socket: () => {
        const socket = new Socket();
        sockets.push(socket);
        return socket;
      },
      backoff: { baseMs: 1000, maxMs: 1000, jitter: 0 },
      heartbeat: false,
    });
    const answers: Record<string, () => unknown> = {
      "people.me": () => ({ person: owner, caller: "session" }),
      "director.get": () => ({ ...status, ...server.status }),
      "director.work": () =>
        directorTools.directorWork.output.parse({ items: server.items, delegateJobDecisions: false }),
      "director.overview": () => ({ spaces: [] }),
      "canvas.get": () => ({ canvas: null }),
      "spaces.get": () => makeSpace({ id: "spc_director", name: "Director", kind: "director" }),
      // Somebody else's job in the same organization. Only director.work may reach the chat.
      "files.read": () => ({ encoding: "utf8", content: "# To do\n", etag: "plan-1" }),
      "jobs.recent": () => ({ items: [{ id: "job_other", title: "Payroll", status: "running" }] }),
    };
    const api = {
      callTool: vi.fn(async (name: string) => {
        const answer = answers[name];
        if (!answer) throw new ApiError("not_found", `unexpected tool ${name}`);
        return answer();
      }),
      getJson: async () => ({ items: [] }),
    } as unknown as ApiClient;
    function Shell({ children }: { children?: ReactNode }) {
      useDirectorLive(owner.id);
      return (
        <>
          {children}
          <Outlet context={{ spaces: [] }} />
        </>
      );
    }
    const router = createMemoryRouter(
      [{ element: <Shell />, children: [{ path: "/director/*", element: <DirectorPage /> }] }],
      { initialEntries: ["/director"] },
    );
    render(
      <MotionProvider>
        <ApiProvider client={api}>
          <QueryClientProvider client={createQueryClient(() => {})}>
            <StreamProvider client={stream}>
              <TipProvider>
                <RouterProvider router={router} />
              </TipProvider>
            </StreamProvider>
          </QueryClientProvider>
        </ApiProvider>
      </MotionProvider>,
    );
    act(() => sockets.at(-1)?.accept());
    await settle();
    return sockets;
  }
  const socketOf = (sockets: Socket[]) => sockets.at(-1) as Socket;

  it("shows a job within a moment of its start and follows it to its end, with no other job", async () => {
    const server = { items: [] as DirectorWorkItem[] };
    const sockets = await open(server);
    expect(screen.getByTestId("chat")).toBeInTheDocument();
    expect(region()).toBeNull();

    server.items = [item({ status: "starting" })];
    act(() => socketOf(sockets).changed());
    await settle();
    expect(names()).toEqual(["Review the orchard plan, Garden Studio, Starting"]);
    expect(screen.getByTestId("chat")).toContainElement(region());

    server.items = [item({ status: "waiting", waiting: [asks("question")] })];
    act(() => socketOf(sockets).changed());
    await settle();
    expect(names()).toEqual(["Review the orchard plan, Garden Studio, Waiting: question"]);

    server.items = [item({ status: "idle" })];
    act(() => socketOf(sockets).changed());
    await settle();
    expect(names()).toEqual(["Review the orchard plan, Garden Studio, Done"]);
    await settle(ENDED_MS);
    expect(region()).toBeNull();
    expect(document.body).not.toHaveTextContent("Payroll");
  });

  it("catches up after the connection drops, without waiting for the next poll", async () => {
    const server = { items: [item()] };
    const sockets = await open(server);
    expect(names()).toEqual(["Review the orchard plan, Garden Studio, Running"]);
    act(() => socketOf(sockets).drop());
    server.items = [
      item({ status: "idle" }),
      item({ jobId: "job_pump", title: "Order the pump", status: "running" }),
    ];
    await settle(1000);
    expect(sockets).toHaveLength(2);
    // Nothing says so on the new socket: reopening it is enough.
    act(() => socketOf(sockets).accept());
    await settle();
    expect(names().sort()).toEqual([
      "Order the pump, Garden Studio, Running",
      "Review the orchard plan, Garden Studio, Done",
    ]);
  });

  it("keeps showing jobs while Director itself is paused", async () => {
    await open({ items: [item()], status: { state: "paused", pausedReason: "person" } });
    expect(names()).toEqual(["Review the orchard plan, Garden Studio, Running"]);
  });
});
