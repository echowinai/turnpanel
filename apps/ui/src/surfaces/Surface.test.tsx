import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { parseInlineTags, type Surface as SurfaceDoc, type SurfaceOutcome } from "@turnpanel/ui-schema";
import { describe, expect, it, vi } from "vitest";
import { TipProvider } from "../design/tip";
import { InlineTag } from "./InlineTag";
import { balancePaneSpans, columnTracks, gridColumnCount, Surface, type SurfaceHost } from "./Surface";

function host(overrides: Partial<SurfaceHost> = {}) {
  const outcomes: SurfaceOutcome[] = [];
  const h: SurfaceHost = {
    onOutcome: vi.fn(async (o: SurfaceOutcome) => {
      outcomes.push(o);
    }),
    ...overrides,
  };
  return { h, outcomes };
}

function show(
  surface: SurfaceDoc,
  h: SurfaceHost,
  extra: { archived?: boolean; answeredBy?: string | null } = {},
) {
  return render(
    <TipProvider>
      <Surface surface={surface} host={h} {...extra} />
    </TipProvider>,
  );
}

const choice: SurfaceDoc = {
  version: 1,
  root: {
    type: "stack",
    children: [
      { type: "heading", text: "Ship when?" },
      {
        type: "choice",
        name: "when",
        action: "ship",
        options: [
          { value: "fri", label: "Ship on Friday" },
          { value: "mon", label: "Ship on Monday" },
        ],
      },
    ],
  },
};

describe("Surface: rich content", () => {
  it("uses preset defaults, independent overrides and semantic headings", () => {
    show(
      {
        version: 1,
        data: { help: "Updated today" },
        root: {
          type: "pane",
          title: "Reviews",
          children: [
            { type: "heading", level: 1, text: "Results", size: "ui", weight: "medium", align: "center" },
            { type: "text", variant: "label", text: "Approved" },
            { type: "text", variant: "value", text: "12", tone: "success", align: "end" },
            { type: "text", variant: "lead", text: "Ready to send" },
            { type: "text", variant: "hint", text: "$help" },
            { type: "text", variant: "caption", weight: "medium", text: "Last week" },
            { type: "text", tone: "muted", text: "Previous result" },
          ],
        },
      },
      host().h,
    );
    expect(screen.getByRole("heading", { level: 2, name: "Results" })).toHaveClass(
      "text-ui",
      "font-medium",
      "text-center",
    );
    expect(screen.getByText("Approved")).toHaveClass("text-ui", "font-semibold");
    expect(screen.getByText("12")).toHaveClass("text-h2", "text-end", "text-accent-deep", "tabular-nums");
    expect(screen.getByText("Ready to send")).toHaveClass("text-h3", "font-medium");
    expect(screen.getByText("Updated today")).toHaveClass("text-ui", "text-ink-muted");
    expect(screen.getByText("Last week")).toHaveClass("text-micro", "font-medium", "text-ink-subtle");
    expect(screen.getByText("Previous result")).toHaveClass("text-ink-muted");
  });
  it("renders milestones in order, copyable code, and an attributed quote", async () => {
    const user = userEvent.setup();
    const { h } = host();
    show(
      {
        version: 1,
        root: {
          type: "stack",
          children: [
            {
              type: "timeline",
              items: [
                { title: "Pilot", when: "Monday", status: "done" },
                { title: "Rollout", status: "blocked", detail: "Waiting for review." },
              ],
            },
            { type: "code", code: "git status --short" },
            {
              type: "quote",
              text: "Start with the pilot.",
              source: "Rollout brief",
              href: "https://example.org/brief",
            },
          ],
        },
      },
      h,
    );
    const [pilot, rollout] = within(screen.getByRole("list")).getAllByRole("listitem");
    expect(pilot).toHaveTextContent("PilotMondayDone");
    expect(rollout).toHaveTextContent("RolloutBlockedWaiting for review.");
    await user.click(screen.getByRole("button", { name: "Copy code" }));
    expect(await navigator.clipboard.readText()).toBe("git status --short");
    expect(screen.getByText("Start with the pilot.").tagName).toBe("BLOCKQUOTE");
    expect(screen.getByRole("link", { name: "Rollout brief" })).toHaveAttribute(
      "href",
      "https://example.org/brief",
    );
  });

  it("renders exact signed values and keeps supplementary content behind a disclosure", () => {
    const { h } = host();
    show(
      {
        version: 1,
        root: {
          type: "stack",
          children: [
            {
              type: "chart",
              title: "Stock change",
              unit: "items",
              items: [
                { label: "North", value: 12 },
                { label: "South", value: -7 },
                { label: "West", value: 0 },
              ],
            },
            {
              type: "disclosure",
              label: "Calculation",
              children: [{ type: "text", text: "Current count minus previous count." }],
            },
          ],
        },
      },
      h,
    );
    const chart = within(screen.getByRole("figure", { name: "Stock change" }));
    expect(chart.getByText("12 items")).toBeVisible();
    expect(chart.getByText("-7 items")).toBeVisible();
    expect(chart.getByText("0 items")).toBeVisible();
    expect(screen.getByText("Calculation").closest("details")).not.toHaveAttribute("open");
  });
});

describe("Surface: results", () => {
  it("reports a choice as a declared outcome, and nothing else", async () => {
    const { h, outcomes } = host();
    show(choice, h);
    await userEvent.click(screen.getByRole("button", { name: "Ship on Friday" }));
    expect(outcomes).toEqual([{ kind: "action", action: "ship", value: "fri" }]);
  });

  it("sends a reply chip as the person's message", async () => {
    const onReply = vi.fn();
    const { h, outcomes } = host({ onReply });
    const [tag] = parseInlineTags("<options><option>Yes</option><option>No</option></options>");
    if (tag?.kind !== "tag") throw new Error("expected a tag");
    render(<InlineTag tag={tag.tag} host={h} />);
    await userEvent.click(screen.getByRole("button", { name: "No" }));
    expect(onReply).toHaveBeenCalledWith("No");
    expect(outcomes).toEqual([]);
  });

  it("reports a form's values on submit, including inputs left as they were", async () => {
    const { h, outcomes } = host();
    show(
      {
        version: 1,
        root: {
          type: "fields",
          children: [
            { type: "input", name: "email", label: "Email", required: true },
            {
              type: "select",
              name: "plan",
              label: "Plan",
              options: [
                { value: "free", label: "Free" },
                { value: "pro", label: "Pro" },
              ],
            },
            { type: "toggle", name: "news", label: "Send news", value: true },
            {
              type: "button",
              label: "Send",
              action: "send",
              submit: true,
            },
          ],
        },
      },
      h,
    );
    const send = screen.getByRole("button", { name: "Send" });
    expect(send).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Email"), "sam@example.org");
    expect(send).toBeEnabled();
    await userEvent.click(send);
    expect(outcomes).toEqual([
      { kind: "form", action: "send", values: { email: "sam@example.org", plan: "free", news: true } },
    ]);
  });

  it("reports the option picked from a select", async () => {
    const { h, outcomes } = host();
    show(
      {
        version: 1,
        root: {
          type: "fields",
          children: [
            {
              type: "select",
              name: "plan",
              label: "Plan",
              options: [
                { value: "free", label: "Free" },
                { value: "pro", label: "Pro" },
              ],
            },
            { type: "button", label: "Send", action: "send", submit: true },
          ],
        },
      },
      h,
    );
    await userEvent.click(screen.getByRole("combobox", { name: "Plan" }));
    await userEvent.click(await screen.findByRole("option", { name: "Pro" }));
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(outcomes).toEqual([{ kind: "form", action: "send", values: { plan: "pro" } }]);
  });

  it("asks before a confirm button reports anything", async () => {
    const { h, outcomes } = host();
    show(
      {
        version: 1,
        root: {
          type: "confirm",
          label: "Delete draft",
          title: "Delete this draft?",
          message: "It can't be undone.",
          action: "delete",
          tone: "danger",
        },
      },
      h,
    );
    await userEvent.click(screen.getByRole("button", { name: "Delete draft" }));
    expect(outcomes).toEqual([]);
    const dialog = await screen.findByRole("dialog", { name: "Delete this draft?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));
    expect(outcomes).toEqual([{ kind: "action", action: "delete" }]);
  });

  it("shows a failed answer in the reserved line and lets the person try again", async () => {
    const { h } = host({
      onOutcome: vi
        .fn()
        .mockRejectedValueOnce(new Error("Someone else already answered."))
        .mockResolvedValue(undefined),
    });
    show(choice, h);
    await userEvent.click(screen.getByRole("button", { name: "Ship on Monday" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Someone else already answered.");
    await userEvent.click(screen.getByRole("button", { name: "Ship on Monday" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});

describe("Surface: who can act", () => {
  it("turns inputs off and says who answered once someone has", () => {
    const { h } = host();
    show(choice, h, { answeredBy: "Priya Shah" });
    expect(screen.getByRole("button", { name: "Ship on Friday" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Answered by Priya Shah");
  });

  it("turns inputs off when the job is archived and keeps the content", () => {
    const { h } = host();
    show(choice, h, { archived: true });
    expect(screen.getByRole("heading", { name: "Ship when?" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ship on Friday" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("final state");
  });

  it("keeps links usable after an answer: they change nothing", () => {
    const { h } = host();
    show(
      {
        version: 1,
        root: {
          type: "stack",
          children: [
            { type: "link", text: "Read the notes", href: "https://example.org/n" },
            {
              type: "choice",
              name: "c",
              action: "a",
              options: [
                { value: "1", label: "One" },
                { value: "2", label: "Two" },
              ],
            },
          ],
        },
      },
      h,
      { answeredBy: "Sam Rivera" },
    );
    expect(screen.getByRole("link", { name: "Read the notes" })).toHaveAttribute(
      "rel",
      "noopener noreferrer",
    );
  });
});

describe("Surface: content", () => {
  it("draws a table from bound data", () => {
    const { h } = host();
    show(
      {
        version: 1,
        data: {
          rows: [
            { name: "Ada", score: 3 },
            { name: "Sam", score: 5 },
          ],
        },
        root: {
          type: "table",
          caption: "Scores",
          columns: [
            { key: "name", label: "Name" },
            { key: "score", label: "Score", align: "end", mono: true },
          ],
          rows: "$rows",
        },
      },
      h,
    );
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(3);
    expect(within(table).getByRole("columnheader", { name: "Score" })).toBeInTheDocument();
    expect(within(table).getByRole("cell", { name: "Sam" })).toBeInTheDocument();
  });

  it("draws progress with its value for assistive technology, and an unknown total as indeterminate", () => {
    const { h } = host();
    show(
      {
        version: 1,
        root: {
          type: "stack",
          children: [
            { type: "progress", label: "Syncing", value: 0.4 },
            { type: "progress", label: "Waiting" },
          ],
        },
      },
      h,
    );
    expect(screen.getByRole("progressbar", { name: "Syncing" })).toHaveAttribute("aria-valuenow", "40");
    expect(screen.getByRole("progressbar", { name: "Waiting" })).not.toHaveAttribute("aria-valuenow");
  });

  it("switches tabs between sections", async () => {
    const { h } = host();
    show(
      {
        version: 1,
        root: {
          type: "tabs",
          children: [
            { type: "section", id: "one", title: "Summary", children: [{ type: "text", text: "All good." }] },
            {
              type: "section",
              id: "two",
              title: "Details",
              children: [{ type: "text", text: "Three checks passed." }],
            },
          ],
        },
      },
      h,
    );
    expect(screen.getByText("All good.")).toBeVisible();
    await userEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(screen.getByText("Three checks passed.")).toBeVisible();
  });

  it("draws an installed app through the host, and says so when it can't", () => {
    const renderApp = vi.fn(() => <div>app body</div>);
    const { h } = host({ renderApp });
    const { unmount } = show(
      { version: 1, root: { type: "app", appId: "app_01jtestaaaaaaaaaaaaaaaaaaa", view: "main" } },
      h,
    );
    expect(renderApp).toHaveBeenCalledWith({ appId: "app_01jtestaaaaaaaaaaaaaaaaaaa", view: "main" });
    expect(screen.getByText("app body")).toBeInTheDocument();
    unmount();
    show({ version: 1, root: { type: "app", appId: "app_01jtestaaaaaaaaaaaaaaaaaaa" } }, host().h);
    expect(screen.getByText("This app can't be shown here.")).toBeInTheDocument();
  });

  it("loads media only from the host's file route", () => {
    const { h } = host({ fileUrl: (p) => `/files?path=${encodeURIComponent(p)}` });
    show(
      { version: 1, root: { type: "image", path: "/space/chart.png", alt: "Sales by month", caption: "Q3" } },
      h,
    );
    const img = screen.getByAltText("Sales by month");
    expect(img).toHaveAttribute("src", "/files?path=%2Fspace%2Fchart.png");
  });

  it("shows a job's picture small with its name, opens it full size, and offers a download when it can't load", async () => {
    const { h } = host({
      fileUrl: (p, o) => `/files?path=${encodeURIComponent(p)}${o?.download ? "&download=1" : ""}`,
    });
    const { unmount } = show(
      { version: 1, root: { type: "image", path: "/work/plot.png", alt: "plot.png" } },
      h,
    );
    // Inside its button the picture is presentational, so it is found by its alt text.
    fireEvent.load(screen.getByAltText("plot.png"));
    await userEvent.click(screen.getByRole("button", { name: "Open full-size preview of plot.png" }));
    expect(await screen.findByRole("dialog", { name: "Preview plot.png" })).toBeInTheDocument();
    unmount();
    show({ version: 1, root: { type: "image", path: "/work/gone.png", alt: "gone.png" } }, h);
    fireEvent.error(screen.getByAltText("gone.png"));
    expect(screen.getByRole("link", { name: "gone.png" })).toHaveAttribute(
      "href",
      "/files?path=%2Fwork%2Fgone.png&download=1",
    );
  });

  it("opens a TurnPanel page from a button", async () => {
    const navigate = vi.fn();
    const { h } = host({ navigate });
    show({ version: 1, root: { type: "button", label: "Open jobs", route: "/s/spc_alpha/jobs" } }, h);
    await userEvent.click(screen.getByRole("button", { name: "Open jobs" }));
    expect(navigate).toHaveBeenCalledWith("/s/spc_alpha/jobs");
  });
});

describe("Surface: refusals and trusted units", () => {
  it("shows a plain message for a document it can't draw instead of guessing", () => {
    const { h } = host();
    show({ version: 1, root: { type: "marquee" } } as never, h);
    expect(screen.getByRole("alert")).toHaveTextContent("This surface can't be shown");
  });

  it("draws a trusted unit through the host's own face, and as unavailable without one", () => {
    const doc: SurfaceDoc = {
      version: 1,
      root: { type: "secret", name: "WEATHER_KEY", label: "Weather key", scope: "space" },
    };
    const { h } = host({ trusted: { secret: (_u, p) => <div>Host face for {String(p.name)}</div> } });
    const { unmount } = show(doc, h);
    expect(screen.getByText("Host face for WEATHER_KEY")).toBeInTheDocument();
    unmount();
    show(doc, host().h);
    expect(screen.getByText(/can't be done here/)).toBeInTheDocument();
  });
});

describe("Surface: default container pane and rich interactive widgets", () => {
  it("wraps framed surfaces in the container pane and switches between Tiled and Single layouts", async () => {
    const user = userEvent.setup();
    const { h } = host();
    const doc: SurfaceDoc = {
      version: 1,
      layout: "tiled",
      icon: "📊",
      root: {
        type: "stack",
        children: [
          {
            type: "pane",
            icon: "✅",
            title: "Active jobs",
            span: 6,
            children: [
              { type: "metric", icon: "⚡", label: "Completed", value: 42, sparkline: [10, 20, 32, 42] },
            ],
          },
          {
            type: "pane",
            title: "Spend split",
            span: 6,
            children: [
              {
                type: "chart",
                variant: "donut",
                title: "Runtime cost",
                items: [
                  { id: "vm", label: "Nodes", value: 80 },
                  { id: "bkp", label: "Backups", value: 20 },
                ],
              },
            ],
          },
        ],
      },
    };
    render(
      <TipProvider>
        <Surface
          framed
          title="Cluster Pulse"
          surfaceId="srf_01jtestaaaaaaaaaaaaaaaaaaa"
          surface={doc}
          host={h}
        />
      </TipProvider>,
    );
    const pane = document.querySelector("[data-surface-pane]");
    expect(pane).toHaveAttribute("data-layout", "tiled");
    expect(screen.getByText("Cluster Pulse")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Single" }));
    expect(pane).toHaveAttribute("data-layout", "single");

    await user.click(screen.getByRole("button", { name: "Expand surface" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("renders interactive OpenStreetMap places, selects a location, and skips external tiles in air-gapped mode", async () => {
    const user = userEvent.setup();
    const { h, outcomes } = host({ airGap: true });
    show(
      {
        version: 1,
        root: {
          type: "map",
          title: "Offsite Venues",
          places: [
            { id: "p1", name: "Loomworks Co-op", category: "Workspace", lat: 45.5262, lng: -122.6814 },
            { id: "p2", name: "Harborline Roasters", category: "Food", lat: 45.5245, lng: -122.6742 },
          ],
          route: ["p1", "p2"],
          action: "pick_place",
        },
      },
      h,
    );
    // Air-gapped mode must never render external OSM tile images.
    expect(document.querySelectorAll("img.tp-osm-tile")).toHaveLength(0);
    expect(screen.getByText("Offline grid (air-gapped)")).toBeInTheDocument();

    // Non-passive wheel listener intercepts scrolling and zooms the map.
    const viewport = screen.getByRole("region", { name: "Offsite Venues" });
    const zoomInEvent = new WheelEvent("wheel", { deltaY: -140, bubbles: true, cancelable: true });
    fireEvent(viewport, zoomInEvent);
    expect(zoomInEvent.defaultPrevented).toBe(true);
    expect(screen.getByText(/z15/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Food" }));
    await user.click(screen.getByRole("button", { name: "Harborline Roasters" }));
    await user.click(screen.getByRole("button", { name: "Select" }));
    expect(outcomes).toEqual([{ kind: "action", action: "pick_place", value: "p2" }]);
  });

  it("keeps a map pin under moving fingers through pan, pinch, and release", () => {
    vi.useFakeTimers();
    try {
      const { h } = host({ airGap: true });
      show(
        {
          version: 1,
          root: {
            type: "map",
            places: [{ id: "p1", name: "Anchor", lat: 0, lng: 0 }],
          },
        },
        h,
      );
      const map = screen.getByRole("region", { name: "Interactive OpenStreetMap" });
      Object.defineProperties(map, {
        clientWidth: { value: 560 },
        clientHeight: { value: 380 },
      });
      const pin = within(map).getByRole("button", { name: "Anchor" });
      const touch = (pointerId: number, clientX: number, clientY: number) => ({
        pointerType: "touch",
        pointerId,
        clientX,
        clientY,
      });

      fireEvent.pointerDown(map, touch(1, 230, 190));
      fireEvent.pointerMove(map, touch(1, 260, 190));
      fireEvent.pointerMove(map, touch(1, 270, 190));
      act(() => vi.advanceTimersToNextFrame());
      expect(Number.parseFloat(pin.style.left)).toBeCloseTo(320);

      fireEvent.pointerDown(map, touch(2, 370, 190));
      fireEvent.pointerMove(map, touch(1, 265, 210));
      fireEvent.pointerMove(map, touch(2, 415, 210));
      act(() => vi.advanceTimersToNextFrame());
      expect(Number.parseFloat(pin.style.left)).toBeCloseTo(340);
      expect(Number.parseFloat(pin.style.top)).toBeCloseTo(210);
      expect(within(map).getByText(/z14\.6$/)).toBeInTheDocument();

      fireEvent.pointerUp(map, touch(1, 265, 210));
      fireEvent.pointerMove(map, touch(2, 435, 210));
      act(() => vi.advanceTimersToNextFrame());
      expect(Number.parseFloat(pin.style.left)).toBeCloseTo(360);
      expect(within(map).getByText(/z14\.6$/)).toBeInTheDocument();

      fireEvent.pointerCancel(map, touch(2, 435, 210));
      fireEvent.pointerMove(map, touch(2, 460, 210));
      act(() => vi.advanceTimersToNextFrame());
      expect(Number.parseFloat(pin.style.left)).toBeCloseTo(360);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders charts across variants and allows interactive toggles", async () => {
    const user = userEvent.setup();
    const { h } = host();
    show(
      {
        version: 1,
        root: {
          type: "stack",
          children: [
            {
              type: "chart",
              variant: "area",
              title: "Throughput",
              categories: ["Mon", "Tue", "Wed"],
              series: [{ id: "local", label: "Local", values: [12, 24, 36] }],
            },
            {
              type: "chart",
              variant: "donut",
              title: "Share",
              items: [
                { id: "a", label: "Local", value: 70 },
                { id: "b", label: "Cloud", value: 30 },
              ],
            },
            {
              type: "chart",
              variant: "funnel",
              title: "Onboarding",
              items: [
                { id: "open", label: "Opened", value: 100 },
                { id: "done", label: "Completed", value: 65 },
              ],
            },
            {
              type: "chart",
              variant: "gauge",
              title: "Node load",
              items: [{ id: "cpu", label: "CPU", value: 48, detail: "5.8 / 12 cores" }],
            },
          ],
        },
      },
      h,
    );
    expect(screen.getByRole("figure", { name: "Throughput" })).toBeInTheDocument();
    expect(screen.getByRole("figure", { name: "Share" })).toBeInTheDocument();
    expect(screen.getByText("65% step")).toBeInTheDocument();
    expect(screen.getByText("48%")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Pie" }));
    expect(screen.getByRole("button", { name: "Pie" })).toHaveAttribute("data-active", "true");
  });

  it("supports interactive compare, board, calendar, simulator, weather, poll and diff widgets", async () => {
    const user = userEvent.setup();
    const { h, outcomes } = host();
    show(
      {
        version: 1,
        root: {
          type: "stack",
          children: [
            {
              type: "compare",
              options: [
                {
                  id: "local",
                  name: "Local Node",
                  price: "$0",
                  recommended: true,
                  specs: { AirGap: "Yes", Latency: "28ms" },
                },
                {
                  id: "team",
                  name: "Team Node",
                  price: "$48",
                  specs: { AirGap: "Yes", Latency: "42ms" },
                },
              ],
              action: "pick_target",
            },
            {
              type: "board",
              items: [{ id: "t1", title: "Ship charts", status: "todo", priority: "High" }],
            },
            {
              type: "calendar",
              year: 2026,
              month: 12,
              selectedDay: 9,
              slots: ["10:00", "13:00"],
              action: "book_slot",
            },
            {
              type: "simulator",
              controls: [{ name: "spaces", label: "Spaces", kind: "slider", min: 1, max: 10, value: 4 }],
              outputs: [
                {
                  label: "Estimated spend",
                  base: 10,
                  terms: [{ control: "spaces", multiplier: 5 }],
                  prefix: "$",
                  primary: true,
                },
              ],
              action: "apply_sim",
            },
            {
              type: "weather",
              location: "Portland Harbor",
              days: [
                { day: "Fri", condition: "Clear", high: 64, low: 47, hourly: [50, 58, 64] },
                { day: "Sat", condition: "Rain", high: 55, low: 44, hourly: [46, 51, 55] },
              ],
            },
            {
              type: "poll",
              question: "Release window",
              options: [
                { id: "fri", label: "Friday", votes: 2 },
                { id: "mon", label: "Monday", votes: 5 },
              ],
              action: "vote",
            },
            {
              type: "diff",
              tabs: [
                { label: "Patch", lines: [{ type: "add", num: "1", text: "+layout: 'tiled'" }] },
                { label: "JSON", code: '{"layout":"tiled"}' },
              ],
            },
          ],
        },
      },
      h,
    );

    // Compare: hide identical rows & choose option
    expect(screen.getAllByText("AirGap")).toHaveLength(2);
    await user.click(screen.getByRole("switch", { name: "Show differences only" }));
    expect(screen.queryByText("AirGap")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Choose Local Node" }));
    expect(outcomes.at(-1)).toEqual({ kind: "action", action: "pick_target", value: "local" });

    // Board: switch to checklist and add a task
    await user.click(screen.getByRole("button", { name: "Checklist" }));
    await user.type(screen.getByLabelText("New task title"), "Verify PR");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(screen.getByText("Verify PR")).toBeInTheDocument();

    // Calendar: select 13:00 and confirm
    await user.click(screen.getByRole("button", { name: "13:00" }));
    await user.click(screen.getByRole("button", { name: /Confirm slot: Dec 9 at 13:00/ }));
    expect(outcomes.at(-1)).toEqual({ kind: "action", action: "book_slot", value: "2026-12-09 13:00" });

    // Simulator: verify live output (10 + 4 * 5 = $30) and submit
    expect(screen.getByText("$30")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Apply configuration" }));
    expect(outcomes.at(-1)).toEqual({ kind: "form", action: "apply_sim", values: { spaces: 4 } });

    // Weather: click Sat
    await user.click(screen.getByRole("button", { name: /Sat/i }));
    expect(screen.getByText(/Sat · Rain/)).toBeInTheDocument();

    // Poll: vote Friday
    await user.click(screen.getByRole("button", { name: /Friday/i }));
    expect(outcomes.at(-1)).toEqual({ kind: "action", action: "vote", value: "fri" });

    // Diff: switch tab
    await user.click(screen.getByRole("button", { name: "JSON" }));
    expect(screen.getByText('{"layout":"tiled"}')).toBeInTheDocument();
  });

  it("balances under-filled and orphaned tiled pane rows to 12 columns and stretches charts to full width", () => {
    expect(balancePaneSpans([8])).toEqual({ wide: [12], medium: [12] });
    expect(balancePaneSpans([6, 6, 6])).toEqual({ wide: [6, 6, 12], medium: [6, 6, 12] });
    expect(balancePaneSpans([4, 6])).toEqual({ wide: [5, 7], medium: [6, 6] });
    expect(balancePaneSpans([4, 4, 4, 7, 5, 12])).toEqual({
      wide: [4, 4, 4, 7, 5, 12],
      medium: [6, 6, 12, 12, 12, 12],
    });

    const { h } = host();
    render(
      <TipProvider>
        <Surface
          framed
          title="Unbalanced Charts"
          surface={{
            version: 1,
            layout: "tiled",
            root: {
              type: "stack",
              children: [
                {
                  type: "pane",
                  title: "Wide Chart",
                  span: 4,
                  children: [
                    {
                      type: "chart",
                      variant: "area",
                      title: "Revenue",
                      categories: ["Q1", "Q2", "Q3"],
                      series: [{ id: "r", label: "Rev", values: [10, 20, 35] }],
                    },
                  ],
                },
              ],
            },
          }}
          host={h}
        />
      </TipProvider>,
    );
    const pane = document.querySelector("[data-pane]");
    expect(pane).toHaveAttribute("data-span", "12");
    expect(pane).toHaveAttribute("data-span-md", "12");
    expect(screen.getByRole("figure", { name: "Revenue" })).toHaveClass("w-full");
  });
});

describe("Surface: layouts fill the panel width", () => {
  it("gives a columns unit one track per child, with the ratio as a share of the full width", () => {
    expect(columnTracks(2, "equal")).toBe("minmax(0, 1fr) minmax(0, 1fr)");
    expect(columnTracks(2, "wide-start")).toBe("minmax(0, 2fr) minmax(0, 1fr)");
    expect(columnTracks(2, "wide-end")).toBe("minmax(0, 1fr) minmax(0, 2fr)");
    expect(columnTracks(1, "wide-start")).toBe("minmax(0, 1fr)");
    expect(columnTracks(3, "equal")).toBe("minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr)");
    expect(columnTracks(4, "equal").split(" minmax")).toHaveLength(4);
  });

  it("never gives a grid more tracks per line than it has children", () => {
    expect(gridColumnCount(3, 2)).toBe(2);
    expect(gridColumnCount(4, 4)).toBe(4);
    expect(gridColumnCount(2, 1)).toBe(1);
    expect(gridColumnCount(6, 0)).toBe(1);
    expect(gridColumnCount(Number.NaN, 5)).toBe(2);

    const { h } = host();
    for (const count of [1, 2, 3, 4]) {
      const { container, unmount } = show(
        {
          version: 1,
          root: {
            type: "grid",
            columns: 4,
            children: Array.from({ length: count }, (_, i) => ({ type: "heading", text: `Column ${i + 1}` })),
          },
        },
        h,
      );
      const grid = container.querySelector("[data-grid-cols]") as HTMLElement;
      expect(grid).toHaveAttribute("data-grid-cols", String(count));
      expect(grid.style.getPropertyValue("--cols")).toBe(String(count));
      // Flex lines grow to fill the width, so neither a short last line nor fewer children leave a gap.
      expect(grid).toHaveClass("flex", "flex-wrap", "[&>*]:grow", "[&>*]:min-w-0");
      expect(grid.className).not.toMatch(/auto-fill|grid-cols/);
      unmount();
    }
  });

  it("applies tiled pane spans only inside the pane group, so nested panes fill their own layout", () => {
    const css = readFileSync(join(process.cwd(), "apps/ui/src/index.css"), "utf8");
    const tileRulesWithColumns = [...css.matchAll(/([^{}]*\.tp-surface-tile[^{}]*)\{([^}]*)\}/g)].filter(
      ([, , body]) => body?.includes("grid-column"),
    );
    expect(tileRulesWithColumns.length).toBe(13);
    for (const [, selector] of tileRulesWithColumns) {
      expect(selector).toContain(".tp-surface-pane-group > .tp-surface-tile");
    }
  });

  it("lets two compare options share the full width instead of a fixed three-column row", () => {
    const { h } = host();
    const { container } = show(
      {
        version: 1,
        root: {
          type: "compare",
          options: [
            { id: "a", name: "Plan A", specs: { Seats: "5" } },
            { id: "b", name: "Plan B", specs: { Seats: "10" } },
          ],
        },
      },
      h,
    );
    const row = container.querySelector("[data-compare-options]") as HTMLElement;
    expect(row.children).toHaveLength(2);
    expect(row).toHaveClass("flex", "flex-wrap", "[&>*]:grow");
    expect(row.className).not.toMatch(/grid-cols/);
  });
});

describe("Surface: widgets respond to their container, not the window", () => {
  // jsdom does not evaluate container queries, so these tests pin the class
  // contract that lets the browser do it: every multi-column widget layout uses
  // a named container query on an ancestor and no viewport breakpoint.
  const VIEWPORT_BREAKPOINT = /(^|\s)(sm|md|lg|xl|2xl):/;

  function containerOf(el: Element, name: string): Element | null {
    return el.closest(`[class~="@container/${name}"]`);
  }

  it("lays compare cards out from the unit's own width and keeps long labels and values intact", () => {
    const { h } = host();
    show(
      {
        version: 1,
        root: {
          type: "compare",
          options: [
            {
              id: "archive",
              name: "Archive to cold storage",
              icon: "🧊",
              tag: "Cold insurance",
              recommended: true,
              specs: { Effort: "Half a day", "Customer impact": "None", Risk: "Low" },
            },
            {
              id: "keep",
              name: "Keep the legacy recordings bucket online",
              tag: "Keep it playable",
              specs: {
                Effort: "Ongoing",
                "Customer impact": "Recordings stay playable",
                Risk: "call_details_export_2024_q3_full_history.parquet",
              },
            },
            {
              id: "delete",
              name: "Delete after export",
              tag: "Cheapest",
              specs: { Effort: "One hour", "Customer impact": "Old calls lost", Risk: "High" },
            },
          ],
        },
      },
      h,
    );

    const grid = document.querySelector("[data-compare-options]");
    expect(grid).not.toBeNull();
    const gridClass = grid?.getAttribute("class") ?? "";
    expect(gridClass).not.toMatch(VIEWPORT_BREAKPOINT);
    // Container width controls how many cards fit per row.
    expect(grid).toHaveClass("[--cols:1]", "@[34rem]/compare:[--cols:2]", "@[52rem]/compare:[--cols:3]");
    expect(grid && containerOf(grid, "compare")).not.toBeNull();

    const cards = document.querySelectorAll("[data-compare-card]");
    expect(cards).toHaveLength(3);
    for (const card of cards) {
      expect(card).toHaveClass("@container/compare-card", "min-w-0");
    }

    // Spec rows stack in a narrow card and sit side by side once the card is wide enough.
    const label = screen.getAllByText("Customer impact")[0] as HTMLElement;
    expect(label.tagName).toBe("DT");
    expect(label.parentElement).toHaveClass("flex-col", "@[17rem]/compare-card:flex-row");
    expect(label).toHaveClass("@[17rem]/compare-card:shrink-0", "wrap-break-word");
    expect(label).not.toHaveClass("wrap-anywhere");
    const longValue = screen.getByText("call_details_export_2024_q3_full_history.parquet");
    expect(longValue.tagName).toBe("DD");
    expect(longValue).toHaveClass("min-w-0", "wrap-anywhere", "@[17rem]/compare-card:text-right");

    // The tag never wraps letter by letter and the title block can shrink beside it.
    const tag = screen.getByText("Keep it playable");
    expect(tag).toHaveClass("shrink-0", "whitespace-nowrap");
    const title = screen.getByText("Keep the legacy recordings bucket online");
    expect(title.closest(".min-w-0.flex-\\[1_1_9rem\\]")).not.toBeNull();
  });

  it("uses only as many compare columns as there are options", () => {
    const { h } = host();
    show(
      {
        version: 1,
        root: {
          type: "compare",
          options: [
            { id: "a", name: "Alpha", specs: { Cost: "$1" } },
            { id: "b", name: "Beta", specs: { Cost: "$2" } },
          ],
        },
      },
      h,
    );
    const grid = document.querySelector("[data-compare-options]");
    expect(grid?.children).toHaveLength(2);
    expect(grid).toHaveClass("flex-wrap", "[&>*]:grow");
  });

  it("keys the board, weather and map layouts off container width", () => {
    const { h } = host({ airGap: true });
    show(
      {
        version: 1,
        root: {
          type: "stack",
          children: [
            { type: "board", items: [{ id: "t1", title: "Ship charts", status: "todo" }] },
            {
              type: "weather",
              location: "Portland Harbor",
              days: [
                { day: "Fri", condition: "Clear", high: 64, low: 47 },
                { day: "Sat", condition: "Rain", high: 55, low: 44 },
              ],
            },
            { type: "map", places: [{ id: "p1", name: "Anchor", lat: 0, lng: 0 }] },
          ],
        },
      },
      h,
    );
    for (const [selector, name] of [
      ["[data-board-grid]", "board"],
      ["[data-weather-days]", "weather"],
      ["[data-map-layout]", "map"],
    ] as const) {
      const el = document.querySelector(selector);
      expect(el, selector).not.toBeNull();
      expect(el?.getAttribute("class") ?? "", selector).not.toMatch(VIEWPORT_BREAKPOINT);
      expect(el?.getAttribute("class") ?? "", selector).toContain(
        name === "weather" ? "/weather:[--cols:" : `/${name}:grid-cols-`,
      );
      expect(el && containerOf(el, name), selector).not.toBeNull();
    }
  });
});
