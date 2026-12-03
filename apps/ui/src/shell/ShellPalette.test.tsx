import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { StreamProvider, toolKey } from "../api/hooks";
import type { StreamClient } from "../api/stream";
import { clearPaletteSnapshots } from "../palette/snapshot";
import { fieldNotes, makeJob, marketing, owner } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { ShellGate } from "./Shell";

const cachedJob = makeJob({ id: "job_draft", title: "Draft the itinerary", spaceId: fieldNotes.id });
const cachedApp = {
  id: "app_01j00000000000000000000000",
  name: "Trip planner",
  description: "Collect ideas",
  status: "installed",
  enabled: true,
};
const jobList = { items: [cachedJob], next: null };
const box = () => screen.getByRole("combobox", { name: "Search items and conversations" });
const results = () => within(screen.getByRole("dialog", { name: "Search" }));
const open = () => fireEvent.keyDown(window, { key: "k", code: "KeyK", ctrlKey: true });

afterEach(() => clearPaletteSnapshots());

it("focuses on the first shortcut while jobs and apps are still loading", async () => {
  const jobs = vi.fn(() => new Promise(() => {}));
  const apps = vi.fn(() => new Promise(() => {}));
  renderPage(<ShellGate />, {
    tools: {
      "spaces.list": () => ({ items: [marketing] }),
      "jobs.recent": jobs,
      "apps.list": apps,
    },
  });
  await screen.findByRole("button", { name: "Search" });
  expect(jobs).toHaveBeenCalled();
  expect(apps).toHaveBeenCalled();
  open();
  expect(box()).toHaveFocus();
  expect(results().getByRole("option", { name: /Marketing/ })).toBeInTheDocument();
  expect(results().getByRole("group", { name: "Actions" })).toBeInTheDocument();
  expect(performance.getEntriesByName("turnpanel.palette.open")).toHaveLength(1);
});

it("restores a reload snapshot, searches locally, and replaces it as refreshed lists arrive", async () => {
  const tools = {
    "spaces.list": () => ({ items: [marketing, fieldNotes] }),
    "jobs.recent": () => jobList,
    "apps.list": (_: unknown, { space }: { space?: string }) => ({
      items: space === fieldNotes.id ? [cachedApp] : [],
    }),
    "search.history.get": () => ({ items: [] }),
  };
  renderPage(<ShellGate />, { tools });
  await screen.findByRole("button", { name: "Search" });
  open();
  await results().findByRole("option", { name: /Draft the itinerary/ });
  await results().findByRole("option", { name: /Trip planner/ });
  cleanup();

  const refreshedJobs = Promise.withResolvers<typeof jobList>();
  const refreshedApps = Promise.withResolvers<{ items: (typeof cachedApp)[] }>();
  const hits = Promise.withResolvers<{ items: unknown[] }>();
  const search = vi.fn(() => hits.promise);
  renderPage(<ShellGate />, {
    tools: {
      ...tools,
      "jobs.recent": () => refreshedJobs.promise,
      "apps.list": (_input, { space }) => (space === fieldNotes.id ? refreshedApps.promise : { items: [] }),
      "jobs.search": search,
    },
  });
  await screen.findByRole("button", { name: "Search" });
  open();
  expect(box()).toHaveFocus();
  expect(results().getByRole("option", { name: /Draft the itinerary/ })).toBeInTheDocument();
  expect(results().getByRole("option", { name: /Trip planner/ })).toBeInTheDocument();

  fireEvent.change(box(), { target: { value: "itiner" } });
  expect(results().getByRole("option", { name: /Draft the itiner/ })).toBeInTheDocument();
  expect(search).not.toHaveBeenCalled();
  await waitFor(() => expect(search).toHaveBeenCalledTimes(1));

  const newJob = makeJob({ id: "job_budget", title: "Review the budget", spaceId: fieldNotes.id });
  await act(() => {
    hits.resolve({
      items: [
        { job: newJob, spaceId: fieldNotes.id, matchedIn: "message", snippet: "The itinerary is ready." },
      ],
    });
    refreshedJobs.resolve({ items: [{ ...cachedJob, title: "Share the itinerary" }], next: null });
    refreshedApps.resolve({ items: [] });
  });
  await results().findByRole("option", { name: /Share the itinerary/ });
  expect(await results().findByText("The itinerary is ready.")).toBeInTheDocument();
  expect(box()).toHaveFocus();
  fireEvent.change(box(), { target: { value: "" } });
  expect(results().queryByRole("option", { name: /Trip planner/ })).toBeNull();
  expect(results().queryByRole("option", { name: /Draft the itinerary/ })).toBeNull();
  cleanup();

  renderPage(<ShellGate />, {
    me: { ...owner, id: "usr_other" },
    tools: { ...tools, "jobs.recent": () => new Promise(() => {}) },
  });
  await screen.findByRole("button", { name: "Search" });
  open();
  expect(results().queryByRole("option", { name: /Share the itinerary/ })).toBeNull();
});

it("refreshes closed results on live events from a space outside the current page", async () => {
  const listeners = new Map<string, (event: unknown) => void>();
  const stream = {
    close: () => undefined,
    currentStatus: () => "open",
    onStatusChange: () => () => undefined,
    subscribe: (topic: string, _from: unknown, receive: (event: unknown) => void) => {
      listeners.set(topic, receive);
      return () => listeners.delete(topic);
    },
  } as unknown as StreamClient;
  let jobItems = [cachedJob];
  let appItems = [cachedApp];
  let spaces = [marketing, fieldNotes];
  const { queryClient } = renderPage(
    <StreamProvider client={stream}>
      <ShellGate />
    </StreamProvider>,
    {
      tools: {
        "spaces.list": () => ({ items: spaces }),
        "jobs.recent": () => ({ items: jobItems, next: null }),
        "apps.list": (_input, { space }) => ({ items: space === fieldNotes.id ? appItems : [] }),
      },
    },
  );
  await screen.findByRole("button", { name: "Search" });
  open();
  await results().findByRole("option", { name: /Draft the itinerary/ });
  await results().findByRole("option", { name: /Trip planner/ });
  fireEvent.keyDown(box(), { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();

  jobItems = [{ ...cachedJob, title: "Share the itinerary" }];
  appItems = [{ ...cachedApp, name: "Trip journal" }];
  act(() => {
    listeners.get(`space:${fieldNotes.id}:jobs`)?.({ type: "job.updated", job: jobItems[0] });
    listeners.get(`space:${fieldNotes.id}:apps`)?.({
      appId: cachedApp.id,
      topic: "app.changed",
      data: {},
    });
  });
  await waitFor(() => {
    expect(queryClient.getQueryData(toolKey("jobs.recent", null, { limit: 200 }))).toMatchObject({
      items: jobItems,
    });
    expect(queryClient.getQueryData(toolKey("apps.list", fieldNotes.id, {}))).toMatchObject({
      items: appItems,
    });
  });
  open();
  expect(results().getByRole("option", { name: /Share the itinerary/ })).toBeInTheDocument();
  expect(results().getByRole("option", { name: /Trip journal/ })).toBeInTheDocument();

  spaces = [marketing];
  await act(() => queryClient.invalidateQueries({ queryKey: toolKey("spaces.list", null) }));
  await waitFor(() => {
    expect(results().queryByRole("option", { name: /Field notes/ })).toBeNull();
    expect(results().queryByRole("option", { name: /Share the itinerary/ })).toBeNull();
    expect(results().queryByRole("option", { name: /Trip journal/ })).toBeNull();
  });
});
