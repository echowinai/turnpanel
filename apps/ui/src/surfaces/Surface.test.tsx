import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { parseInlineTags, type Surface as SurfaceDoc, type SurfaceOutcome } from "@turnpanel/ui-schema";
import { describe, expect, it, vi } from "vitest";
import { TipProvider } from "../design/tip";
import { InlineTag } from "./InlineTag";
import { Surface, type SurfaceHost } from "./Surface";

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
