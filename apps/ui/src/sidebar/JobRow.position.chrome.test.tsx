import { screen, within } from "@testing-library/react";
import type { Job } from "@turnpanel/api";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SpacePanel } from "../spaces/SpacePanel";
import { findChrome, uiStylesheet } from "../testing/chrome";
import { makeJob, marketing, owner } from "../testing/fixtures";
import { renderPage } from "../testing/harness";

// Ticket #142: a job row's status dot sits at the row's centre right in every state, at every depth, selected or
// not, and never moves the row's icon or title. Measured in a real Chromium with the UI's real stylesheet, since
// jsdom has no layout. Without a browser installed these skip and say so.

const chrome = findChrome();
if (!chrome)
  console.warn(
    "Skipping the sidebar dot position tests: no Chrome for Testing, Chromium or Chrome was found.",
  );
const maybe = chrome ? describe : describe.skip;

const development = {
  id: "app_development",
  name: "Development",
  description: "Kanban board for tickets",
  version: "1",
  status: "installed",
  enabled: true,
  capabilities: [],
  views: [],
  problem: null,
};

const fromApp = (id: string, title: string, over: Partial<Job> = {}) =>
  makeJob({ id, title, origin: { kind: "app", appId: development.id }, ...over });
const shellTask = {
  taskId: "tsk_build",
  kind: "shell" as const,
  title: "npm run build",
  status: "running" as const,
  startedAt: "2026-10-20T09:01:00.000Z",
};

/** One job per state the dot has: under the app, at the top of Jobs (pinned and regular) and as a sub-agent. */
const JOBS: Job[] = [
  // The screenshot's case: waiting in the background under the app, and the open job.
  fromApp("job_release", "Release base image", { tasks: [shellTask] }),
  fromApp("job_cut", "Cut a new release"),
  fromApp("job_app_run", "Sort the backlog", { status: "running" }),
  fromApp("job_app_needs", "Approve the deploy", { status: "waiting" }),
  fromApp("job_app_failed", "Rebuild the index", { status: "failed" }),
  fromApp("job_app_paused", "Summarise the week", { status: "paused_usage_limit" }),
  makeJob({ id: "job_pinned", title: "Pinned and running", status: "running" }),
  makeJob({
    id: "job_top_wait",
    title: "Watch the deploy with a title long enough to truncate",
    tasks: [shellTask],
  }),
  makeJob({ id: "job_top_needs", title: "Needs a reply", status: "waiting" }),
  makeJob({ id: "job_top_failed", title: "Broke on lint", status: "failed" }),
  makeJob({ id: "job_parent", title: "Plan the launch", status: "running" }),
  makeJob({ id: "job_child", title: "Draft the launch post", parentJobId: "job_parent", status: "running" }),
  makeJob({ id: "job_child_done", title: "Collect the screenshots", parentJobId: "job_parent" }),
  makeJob({
    id: "job_agent",
    title: "Explore the codebase",
    parentJobId: "job_parent",
    status: "running",
    origin: { kind: "harness_subagent", callId: "call_1" },
  }),
];

async function panelMarkup(openJobId: string, inactiveJobId?: string): Promise<string> {
  renderPage(<SpacePanel space={marketing} isJobInactive={(job) => job.id === inactiveJobId} />, {
    tools: {
      "spaces.list": () => ({ items: [marketing] }),
      "rail.layout.get": () => ({ order: [], more: [] }),
      "jobs.list": () => ({ items: JOBS, next: null }),
      "jobs.pins": () => ({ jobIds: ["job_pinned"] }),
      "apps.list": () => ({ items: [development] }),
      "skills.find": () => ({ items: [] }),
      "harnesses.list": () => ({ items: [] }),
    },
    route: "/spaces/:spaceId/*",
    path: `/spaces/${marketing.id}/jobs/${openJobId}`,
    me: { id: owner.id, role: owner.role },
  });
  const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
  await within(panel).findByRole("link", { name: /Release base image/ });
  await within(panel).findByRole("link", { name: /Explore the codebase/ });
  await within(panel).findByRole("link", { name: /Pinned and running/ });
  if (inactiveJobId) await within(panel).findByRole("button", { name: "Archive inactive job" });
  return panel.outerHTML;
}

interface Measured {
  id: string;
  /** How far the dot's centre is from the row's vertical centre, and its right edge from the row's right edge. */
  dy: number;
  right: number;
  /** The leading icon's left edge from the row's own left edge: the same for every row whatever its state. */
  iconInset: number;
  /** The icon's left edge in the page, to line siblings up. */
  iconLeft: number;
  /** The title's right edge against the dot's left edge: positive when they overlap. */
  titleOverDot: number;
  inFlow: boolean;
}

maybe("a job row's status dot in a real browser", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: chrome as string });
  }, 30_000);
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(() => window.localStorage.clear());

  async function measure(
    html: string,
    opts: { theme: "light" | "dark"; width: number },
  ): Promise<Measured[]> {
    const css = await uiStylesheet(html, ["sidebar/sidebar.css"]);
    const page = await browser.newPage({ viewport: { width: opts.width, height: 1400 } });
    try {
      await page.setContent(
        `<!doctype html><html data-theme="${opts.theme}"><head><style>${css}</style></head>` +
          `<body class="bg-frame"><div style="width:${opts.width}px;height:1400px;display:flex">${html}</div></body></html>`,
      );
      return await page.$$eval("[data-job-row]", (rows) =>
        rows.map((row) => {
          const r = row.getBoundingClientRect();
          const dot = row.querySelector(".sidebar-status-dot") as HTMLElement;
          const d = dot.getBoundingClientRect();
          const icon = (
            row.querySelector("[aria-hidden='true'].select-none") as HTMLElement
          ).getBoundingClientRect();
          const title = (
            row.querySelector("[data-job-title-id] > span") as HTMLElement
          ).getBoundingClientRect();
          return {
            id: row.getAttribute("data-job-row") ?? "",
            dy: Math.round((d.top + d.height / 2 - (r.top + r.height / 2)) * 10) / 10,
            right: Math.round((r.right - d.right) * 10) / 10,
            iconInset: Math.round((icon.left - r.left) * 10) / 10,
            iconLeft: Math.round(icon.left * 10) / 10,
            titleOverDot: Math.round((title.right - d.left) * 10) / 10,
            inFlow: getComputedStyle(dot).position !== "absolute",
          };
        }),
      );
    } finally {
      await page.close();
    }
  }

  it.each(["light", "dark"] as const)(
    "tints pinned rows at every width in %s",
    async (theme) => {
      const html = await panelMarkup("job_release");
      const css = await uiStylesheet(html, ["sidebar/sidebar.css"]);
      for (const width of [240, 320, 390]) {
        const page = await browser.newPage({ viewport: { width, height: 1400 } });
        try {
          await page.setContent(
            `<!doctype html><html data-theme="${theme}"><head><style>${css}</style></head><body class="bg-frame"><div style="width:${width}px;height:1400px;display:flex">${html}</div></body></html>`,
          );
          // The markup captures React's initial disclosure frame; settle it before measuring the static page.
          await page.locator("[style]").evaluateAll((sections) => {
            for (const section of sections) {
              if ((section as HTMLElement).style.height === "0px")
                (section as HTMLElement).style.height = "auto";
              (section as HTMLElement).style.transform = "none";
              (section as HTMLElement).style.opacity = "1";
            }
          });
          // Pins stay in the one list with no divider; a faint tint sets them apart from the other rows.
          await expect(page.locator("[data-pinned-divider]").count()).resolves.toBe(0);
          const background = (id: string) =>
            page.locator(`[data-job-row="${id}"]`).evaluate((el) => getComputedStyle(el).backgroundColor);
          const pinned = await background("job_pinned");
          expect(pinned).not.toBe("rgba(0, 0, 0, 0)");
          expect(pinned).not.toBe(await background("job_parent"));
        } finally {
          await page.close();
        }
      }
    },
    60_000,
  );

  it.each(["light", "dark"] as const)(
    "mutes inactive titles and keeps Archive visible in %s",
    async (theme) => {
      const html = await panelMarkup("job_release", "job_cut");
      const css = await uiStylesheet(html, ["sidebar/sidebar.css"]);
      const page = await browser.newPage();
      try {
        await page.setContent(
          `<!doctype html><html data-theme="${theme}"><head><style>${css}</style></head><body class="bg-frame">${html}</body></html>`,
        );
        const color = (id: string) =>
          page.locator(`[data-job-title-id="${id}"]`).evaluate((el) => getComputedStyle(el).color);
        expect(await color("job_cut")).not.toBe(await color("job_app_run"));
        const archive = page.getByRole("button", { name: "Archive inactive job", includeHidden: true });
        await expect(archive.evaluate((el) => getComputedStyle(el).opacity)).resolves.toBe("1");
        await expect(archive.evaluate((el) => getComputedStyle(el).pointerEvents)).resolves.toBe("auto");
      } finally {
        await page.close();
      }
    },
    30_000,
  );

  const byId = (rows: Measured[]) => new Map(rows.map((r) => [r.id, r]));

  it.each([
    { theme: "dark" as const, width: 320, open: "job_release" },
    { theme: "light" as const, width: 320, open: "job_release" },
    { theme: "dark" as const, width: 240, open: "job_top_wait" },
    { theme: "light" as const, width: 390, open: "job_agent" },
  ])(
    "sits at the centre right of every row, $theme at $width px with $open open",
    async ({ theme, width, open }) => {
      const rows = await measure(await panelMarkup(open), { theme, width });
      expect(rows.map((r) => r.id).sort()).toEqual(JOBS.map((j) => j.id).sort());
      for (const row of rows) {
        expect({ id: row.id, inFlow: row.inFlow }).toEqual({ id: row.id, inFlow: false });
        expect(Math.abs(row.dy), `${row.id} is off the row's middle`).toBeLessThanOrEqual(0.5);
        // right-2: 8px in from the row's right edge.
        expect(row.right, `${row.id} is not at the right`).toBeCloseTo(8, 0);
        // pl-3 then the 35px icon box, whose 35px tile centres in it: the icon starts 12px in on every row.
        expect(row.iconInset, `${row.id}'s icon moved`).toBeCloseTo(12, 0);
        expect(row.titleOverDot, `${row.id}'s title runs under the dot`).toBeLessThanOrEqual(0);
      }
      const at = byId(rows);
      const lined = (a: string, b: string) => expect(at.get(a)?.iconLeft).toBe(at.get(b)?.iconLeft);
      // The screenshot's pair: the selected row waiting in the background and its idle sibling under the app.
      lined("job_release", "job_cut");
      for (const id of ["job_app_run", "job_app_needs", "job_app_failed", "job_app_paused"])
        lined(id, "job_cut");
      for (const id of ["job_top_wait", "job_top_needs", "job_top_failed", "job_parent"])
        lined(id, "job_pinned");
      lined("job_child", "job_child_done");
      // The dots line up down the column too.
      const dotRight = rows.map((r) => r.right);
      expect(Math.max(...dotRight) - Math.min(...dotRight)).toBeLessThanOrEqual(0.5);
    },
    60_000,
  );
});
