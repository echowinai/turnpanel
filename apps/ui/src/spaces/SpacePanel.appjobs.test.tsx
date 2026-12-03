import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { makeJob, marketing, owner } from "../testing/fixtures";
import { renderPage, type ToolHandler } from "../testing/harness";
import { SpacePanel } from "./SpacePanel";

// Jobs an app started list under that app instead of in Jobs (screens.md section 2).

const budget = (over: Record<string, unknown> = {}) => ({
  id: "app_budget",
  name: "Budget tracker",
  description: "Spend per campaign",
  version: "1",
  status: "installed",
  enabled: true,
  capabilities: [],
  views: [],
  problem: null,
  ...over,
});

const fromApp = (id: string, title: string, over = {}) =>
  makeJob({ id, title, origin: { kind: "app", appId: "app_budget" }, ...over });

const JOBS = [
  makeJob({ id: "job_plain", title: "Draft the post" }),
  fromApp("job_done", "Reconcile March", { updatedAt: "2026-10-01T09:00:00.000Z" }),
  fromApp("job_run", "Sort receipts", { status: "running", updatedAt: "2026-09-01T09:00:00.000Z" }),
  makeJob({ id: "job_orphan", title: "Gone app run", origin: { kind: "app", appId: "app_gone" } }),
];
const ARCHIVED = fromApp("job_arch", "Last year's totals", { archivedAt: "2026-08-01T09:00:00.000Z" });

function setup(opts: { apps?: unknown[]; extra?: Record<string, ToolHandler> } = {}) {
  const tools: Record<string, ToolHandler> = {
    "spaces.list": () => ({ items: [marketing] }),
    "rail.layout.get": () => ({ order: [], more: [] }),
    "jobs.list": (input) => ({
      next: null,
      items: (input as { includeArchived?: boolean }).includeArchived ? [...JOBS, ARCHIVED] : JOBS,
    }),
    "apps.list": () => ({ items: opts.apps ?? [budget()] }),
    "skills.find": () => ({ items: [] }),
    "harnesses.list": () => ({ items: [] }),
    ...opts.extra,
  };
  return renderPage(<SpacePanel space={marketing} />, {
    tools,
    route: "/spaces/:spaceId/*",
    path: `/spaces/${marketing.id}/jobs`,
    me: { id: owner.id, role: owner.role },
  });
}

const KEY = `turnpanel.ui.${owner.id}.appJobs`;

describe("jobs an app started, in the panel", () => {
  beforeEach(() => window.localStorage.clear());

  it("lists them under the app, running first, and not in Jobs", async () => {
    setup();
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    const group = await within(panel).findByRole("group", { name: "Jobs started by Budget tracker" });
    const rows = within(group).getAllByRole("link");
    expect(rows.map((r) => r.getAttribute("aria-label"))).toEqual([
      "Sort receipts, running",
      "Reconcile March, done",
    ]);
    const jobsRegion = within(panel).getByRole("region", { name: "Jobs" });
    expect(within(jobsRegion).queryByRole("link", { name: /Sort receipts/ })).not.toBeInTheDocument();
    expect(within(jobsRegion).getByRole("link", { name: /Draft the post/ })).toBeInTheDocument();
  });

  it("folds the app's jobs with its caret, and remembers that for the person", async () => {
    setup();
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    await userEvent.click(
      await within(panel).findByRole("button", { name: "Hide jobs started by Budget tracker" }),
    );
    await waitFor(() =>
      expect(
        within(panel).queryByRole("group", { name: "Jobs started by Budget tracker" }),
      ).not.toBeInTheDocument(),
    );
    expect(JSON.parse(window.localStorage.getItem(KEY) ?? "{}")).toEqual({ app_budget: false });
    expect(
      within(panel).getByRole("button", { name: "Show jobs started by Budget tracker" }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("starts folded when the person folded it before", async () => {
    window.localStorage.setItem(KEY, JSON.stringify({ app_budget: false }));
    setup();
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    expect(
      await within(panel).findByRole("button", { name: "Show jobs started by Budget tracker" }),
    ).toBeInTheDocument();
    expect(within(panel).queryByRole("link", { name: /Sort receipts/ })).not.toBeInTheDocument();
  });

  it("falls back to Jobs for a job whose app is not installed", async () => {
    setup();
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    const jobsRegion = await within(panel).findByRole("region", { name: "Jobs" });
    expect(await within(jobsRegion).findByRole("link", { name: /Gone app run/ })).toBeInTheDocument();
  });

  it("falls back to Jobs for all of them when the app is turned off", async () => {
    setup({ apps: [budget({ enabled: false })] });
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    const jobsRegion = await within(panel).findByRole("region", { name: "Jobs" });
    expect(await within(jobsRegion).findByRole("link", { name: /Sort receipts/ })).toBeInTheDocument();
    expect(
      within(panel).queryByRole("group", { name: "Jobs started by Budget tracker" }),
    ).not.toBeInTheDocument();
  });

  it("shows an app's archived jobs under it only while Show archived is on", async () => {
    setup();
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    await within(panel).findByRole("group", { name: "Jobs started by Budget tracker" });
    expect(within(panel).queryByRole("link", { name: /Last year's totals/ })).not.toBeInTheDocument();
    await userEvent.click(within(panel).getByRole("button", { name: "Show archived" }));
    const group = await within(panel).findByRole("group", { name: "Jobs started by Budget tracker" });
    expect(await within(group).findByRole("link", { name: /Last year's totals/ })).toBeInTheDocument();
  });

  // An app that started more jobs than a page holds once hid every other job in the space (the GTM space: 46 of
  // the newest 50 were an app's, so Jobs showed four). Jobs asks for everything but the apps' work, and pages on.
  it("never lets an app's jobs take Jobs' room, and loads older jobs as Jobs is scrolled", async () => {
    const many = Array.from({ length: 60 }, (_, i) => fromApp(`job_app_${100 + i}`, `Story ${i}`));
    const mine = Array.from({ length: 60 }, (_, i) =>
      makeJob({
        id: `job_own_${100 + i}`,
        title: `Own job ${i}`,
        updatedAt: new Date(Date.UTC(2026, 9, 1, 12, 0) - i * 60_000).toISOString(),
      }),
    );
    const asked: Record<string, unknown>[] = [];
    const page = (list: ReturnType<typeof makeJob>[], cursor: unknown) => {
      const start = typeof cursor === "string" ? Number(cursor) : 0;
      const end = start + 50;
      return { items: list.slice(start, end), next: end < list.length ? String(end) : null };
    };
    setup({
      extra: {
        "jobs.list": (input) => {
          const i = input as { appIds?: string[]; excludeAppIds?: string[]; cursor?: string };
          asked.push(i as Record<string, unknown>);
          if (i.appIds) return page(many, i.cursor);
          return page(i.excludeAppIds?.includes("app_budget") ? mine : [...many, ...mine], i.cursor);
        },
      },
    });
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    const jobsRegion = await within(panel).findByRole("region", { name: "Jobs" });
    expect(await within(jobsRegion).findByRole("link", { name: /Own job 0,/ })).toBeInTheDocument();
    expect(within(jobsRegion).queryByRole("link", { name: /Story/ })).not.toBeInTheDocument();
    expect(asked).toContainEqual(expect.objectContaining({ excludeAppIds: ["app_budget"], limit: 50 }));
    expect(asked).toContainEqual(expect.objectContaining({ appIds: ["app_budget"], limit: 50 }));

    // The sidebar shows its rows a window at a time; past the 50 loaded, the next page comes from the server.
    expect(within(jobsRegion).queryByRole("link", { name: /Own job 55,/ })).not.toBeInTheDocument();
    const more = () => within(jobsRegion).getByRole("button", { name: /Show (\d+ )?more/ });
    await userEvent.click(more());
    await userEvent.click(more());
    await waitFor(() => expect(asked).toContainEqual(expect.objectContaining({ cursor: "50" })));
    expect(await within(jobsRegion).findByRole("link", { name: /Own job 55,/ })).toBeInTheDocument();
  });
});
