import { screen, waitFor } from "@testing-library/react";
import { ApiError, type JobEvent } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { routes } from "../routes";
import { fieldNotes, makeJob, marketing, owner } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { placePath, placeTarget, readLastSpace, readPlace, writePlace } from "./resume";

const budget = {
  id: "app_budget",
  name: "Budget tracker",
  description: "Spend per campaign",
  version: "1",
  status: "installed" as const,
  enabled: true,
  capabilities: [],
  views: [],
  problem: null,
};

const events = [
  { kind: "job.created", data: { harness: "pi", createdBy: { type: "person", id: owner.id } } },
  { kind: "message.user", turnId: "t1", data: { messageId: "u1", text: "Plan the launch", attachments: [] } },
].map(
  (e, i) =>
    ({
      ...e,
      jobId: "job_plan",
      spaceId: fieldNotes.id,
      seq: i + 1,
      id: `evt_${i}`,
      at: "2026-10-20T09:00:00.000Z",
    }) as JobEvent,
);

/** The server's side: which jobs and apps are there, and each space's Home app. */
let jobs: string[];
let apps: (typeof budget)[];
let homes: Record<string, string | null>;
/** The server takes its time over these tools: they never answer. */
let held: string[];
const hold = <T,>(tool: string, answer: () => T) => (held.includes(tool) ? new Promise(() => {}) : answer());

function setup(path: string) {
  return renderPage(<span />, {
    routes,
    path,
    me: { id: owner.id, role: "owner" },
    tools: {
      "spaces.list": () => ({ items: [marketing, fieldNotes] }),
      "jobs.list": () => ({ next: null, items: [] }),
      "jobs.recent": () => ({ next: null, items: [] }),
      "jobs.get": (input) => {
        if (held.includes("jobs.get")) return new Promise(() => {});
        const { jobId } = input as { jobId: string };
        if (!jobs.includes(jobId)) return new ApiError("not_found", "No such job.");
        return {
          job: makeJob({ id: jobId, title: "Launch plan", spaceId: fieldNotes.id }),
          events,
          more: false,
        };
      },
      "harnesses.list": () => ({ items: [] }),
      "apps.list": () => hold("apps.list", () => ({ items: apps })),
      "apps.home": (_input, ctx) => hold("apps.home", () => ({ appId: homes[ctx.space ?? ""] ?? null })),
    },
    // Opening an app's session stays pending, as a frame that is still loading.
    postJson: () => new Promise(() => {}),
  });
}

const sheet = () => document.querySelector("main") as HTMLElement;

// jsdom lays nothing out: give every box a tall content and a short window so the sheet can scroll.
const descriptors = {
  scrollHeight: Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight"),
  clientHeight: Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight"),
};

describe("coming back to a space", () => {
  beforeEach(() => {
    jobs = ["job_plan"];
    apps = [budget];
    homes = {};
    held = [];
    Object.defineProperty(Element.prototype, "scrollHeight", { configurable: true, get: () => 3000 });
    Object.defineProperty(Element.prototype, "clientHeight", { configurable: true, get: () => 600 });
  });
  afterEach(() => {
    window.localStorage.clear();
    for (const [name, d] of Object.entries(descriptors)) {
      if (d) Object.defineProperty(Element.prototype, name, d);
    }
  });

  it("opens the same chat at the same scroll position", async () => {
    const { router } = setup(`/spaces/${fieldNotes.id}/jobs/job_plan`);
    expect(await screen.findByText("Plan the launch")).toBeInTheDocument();
    // The person scrolls partway up the transcript.
    sheet().dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
    sheet().scrollTop = 900;
    sheet().dispatchEvent(new Event("scroll"));

    await router.navigate(`/spaces/${marketing.id}`);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs`));
    sheet().scrollTop = 0;

    await router.navigate(`/spaces/${fieldNotes.id}`);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/jobs/job_plan`),
    );
    expect(await screen.findByText("Plan the launch")).toBeInTheDocument();
    await waitFor(() => expect(sheet().scrollTop).toBe(900));
    expect(readPlace(owner.id, fieldNotes.id)).toEqual({
      path: `/spaces/${fieldNotes.id}/jobs/job_plan`,
      top: 900,
      atEnd: false,
    });
  });

  it("opens the same page with its query, ahead of the Home app", async () => {
    homes[fieldNotes.id] = "app_budget";
    writePlace(owner.id, fieldNotes.id, {
      path: `/spaces/${fieldNotes.id}/memory?tab=skills`,
      top: 0,
      atEnd: true,
    });
    const { router } = setup(`/spaces/${fieldNotes.id}`);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/memory`));
    expect(router.state.location.search).toBe("?tab=skills");
  });

  it("opens the same app", async () => {
    const { router } = setup(`/spaces/${fieldNotes.id}/apps/app_budget`);
    await waitFor(() => expect(readPlace(owner.id, fieldNotes.id)?.path).toContain("/apps/app_budget"));
    await router.navigate(`/spaces/${marketing.id}`);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs`));
    await router.navigate(`/spaces/${fieldNotes.id}`);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/apps/app_budget`),
    );
  });

  it("shows the chat's shape, not an empty sheet, while it checks the chat is still there", async () => {
    writePlace(owner.id, fieldNotes.id, {
      path: `/spaces/${fieldNotes.id}/jobs/job_plan`,
      top: 0,
      atEnd: true,
    });
    held = ["jobs.get"];
    setup(`/spaces/${fieldNotes.id}`);
    expect(await screen.findByRole("status", { name: "Opening the job" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
  });

  it("shows an app's shape while it checks the app it left off in", async () => {
    writePlace(owner.id, fieldNotes.id, {
      path: `/spaces/${fieldNotes.id}/apps/app_budget`,
      top: 0,
      atEnd: true,
    });
    held = ["apps.list"];
    setup(`/spaces/${fieldNotes.id}`);
    expect(await screen.findByRole("status", { name: "Opening the app" })).toBeInTheDocument();
  });

  it("shows a page's shape while it finds out where a space with no place opens", async () => {
    held = ["apps.home"];
    setup(`/spaces/${fieldNotes.id}`);
    expect(await screen.findByRole("status", { name: "Opening the space" })).toBeInTheDocument();
  });

  it("falls back to the Home app when the chat was deleted", async () => {
    homes[fieldNotes.id] = "app_budget";
    writePlace(owner.id, fieldNotes.id, {
      path: `/spaces/${fieldNotes.id}/jobs/job_gone`,
      top: 400,
      atEnd: false,
    });
    const { router } = setup(`/spaces/${fieldNotes.id}`);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/apps/app_budget`),
    );
  });

  it("falls back to the new job page when the app was uninstalled", async () => {
    apps = [];
    writePlace(owner.id, fieldNotes.id, {
      path: `/spaces/${fieldNotes.id}/apps/app_budget`,
      top: 0,
      atEnd: true,
    });
    const { router } = setup(`/spaces/${fieldNotes.id}`);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/jobs`));
  });

  it("falls back when the app was turned off", async () => {
    apps = [{ ...budget, enabled: false }];
    writePlace(owner.id, fieldNotes.id, {
      path: `/spaces/${fieldNotes.id}/apps/app_budget`,
      top: 0,
      atEnd: true,
    });
    const { router } = setup(`/spaces/${fieldNotes.id}`);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/jobs`));
  });

  it("reopens TurnPanel in the space the person was last in", async () => {
    const first = setup(`/spaces/${fieldNotes.id}/memory`);
    await waitFor(() => expect(readLastSpace(owner.id)).toBe(fieldNotes.id));
    first.router.dispose();

    const { router } = setup("/");
    await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/memory`));
  });
});

describe("a page opened from another", () => {
  beforeEach(() => {
    jobs = ["job_plan", "job_brief"];
    apps = [budget];
    homes = {};
    held = [];
    Object.defineProperty(Element.prototype, "scrollHeight", { configurable: true, get: () => 3000 });
    Object.defineProperty(Element.prototype, "clientHeight", { configurable: true, get: () => 600 });
  });
  afterEach(() => {
    window.localStorage.clear();
    for (const [name, d] of Object.entries(descriptors)) {
      if (d) Object.defineProperty(Element.prototype, name, d);
    }
  });

  /** A chat open at the end of its transcript, where a job's view leaves the sheet. */
  async function atTheEndOfAChat() {
    const result = setup(`/spaces/${fieldNotes.id}/jobs/job_plan`);
    expect(await screen.findByText("Plan the launch")).toBeInTheDocument();
    sheet().scrollTop = 2400;
    sheet().dispatchEvent(new Event("scroll"));
    return result;
  }

  it("opens the new job page at its top, the caret in the message box", async () => {
    const { router } = await atTheEndOfAChat();
    await router.navigate(`/spaces/${fieldNotes.id}/jobs/new`);
    expect(await screen.findByRole("heading", { name: "New job" })).toBeInTheDocument();
    await waitFor(() => expect(sheet().scrollTop).toBe(0));
    const field = screen.getByRole("textbox", { name: /^Message / });
    await waitFor(() => expect(field).toHaveFocus());
    expect(sheet().scrollTop).toBe(0);
  });

  it("starts any other page at its top", async () => {
    const { router } = await atTheEndOfAChat();
    await router.navigate(`/spaces/${fieldNotes.id}/memory`);
    await waitFor(() => expect(readPlace(owner.id, fieldNotes.id)?.path).toContain("/memory"));
    await waitFor(() => expect(sheet().scrollTop).toBe(0));
  });

  it("keeps the scroll when a page only changes its query", async () => {
    const { router } = setup(`/spaces/${fieldNotes.id}/memory`);
    await waitFor(() => expect(readPlace(owner.id, fieldNotes.id)?.path).toContain("/memory"));
    sheet().scrollTop = 500;
    await router.navigate(`/spaces/${fieldNotes.id}/memory?tab=skills`);
    await waitFor(() => expect(router.state.location.search).toBe("?tab=skills"));
    expect(sheet().scrollTop).toBe(500);
  });

  it("leaves a chat's scroll to the chat", async () => {
    const { router } = await atTheEndOfAChat();
    await router.navigate(`/spaces/${fieldNotes.id}/jobs/job_brief`);
    expect(await screen.findByText("Plan the launch")).toBeInTheDocument();
    await waitFor(() => expect(readPlace(owner.id, fieldNotes.id)?.path).toContain("/jobs/job_brief"));
    expect(sheet().scrollTop).not.toBe(0);
  });
});

describe("placePath", () => {
  it("keeps a page inside the space with its lasting query", () => {
    expect(placePath("spc_a", "/spaces/spc_a/files", "?path=%2Fdocs")).toBe(
      "/spaces/spc_a/files?path=%2Fdocs",
    );
  });

  it("drops what only acts once on arrival", () => {
    expect(placePath("spc_a", "/spaces/spc_a/jobs/job_1", "?message=m1")).toBe("/spaces/spc_a/jobs/job_1");
    expect(placePath("spc_a", "/spaces/spc_a/jobs/new", "?prompt=Hi&x=1")).toBe("/spaces/spc_a/jobs/new?x=1");
  });

  it("has nothing for the space's own address or another space", () => {
    expect(placePath("spc_a", "/spaces/spc_a", "")).toBeNull();
    expect(placePath("spc_a", "/spaces/spc_a/", "")).toBeNull();
    expect(placePath("spc_a", "/spaces/spc_b/jobs", "")).toBeNull();
  });
});

describe("placeTarget", () => {
  it("names the job or app a page needs, and nothing for other pages", () => {
    expect(placeTarget("/spaces/s/jobs/job_1")).toEqual({ kind: "job", id: "job_1" });
    expect(placeTarget("/spaces/s/jobs/job_1/browser")).toEqual({ kind: "job", id: "job_1" });
    expect(placeTarget("/spaces/s/apps/app_1")).toEqual({ kind: "app", id: "app_1" });
    expect(placeTarget("/spaces/s/jobs/new")).toBeNull();
    expect(placeTarget("/spaces/s/jobs/all")).toBeNull();
    expect(placeTarget("/spaces/s/apps")).toBeNull();
  });
});

describe("readPlace", () => {
  afterEach(() => window.localStorage.clear());

  it("ignores a stored place that isn't this space's or isn't a place", () => {
    window.localStorage.setItem(
      `turnpanel.ui.${owner.id}.lastPlace.spc_a`,
      JSON.stringify({ path: "/spaces/spc_b/x" }),
    );
    expect(readPlace(owner.id, "spc_a")).toBeNull();
    window.localStorage.setItem(`turnpanel.ui.${owner.id}.lastPlace.spc_a`, "not json");
    expect(readPlace(owner.id, "spc_a")).toBeNull();
  });
});
