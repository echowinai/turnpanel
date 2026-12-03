import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { routes } from "../routes";
import { writePlace } from "../spaces/resume";
import { fieldNotes, marketing, owner } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { DOUBLE_CLICK_MS } from "./useSpaceClick";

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

/** Each space's Home app, as the server keeps it. */
let homes: Record<string, string | null>;

function setup(path: string) {
  const view = renderPage(<span />, {
    routes,
    path,
    me: { id: owner.id, role: "owner" },
    tools: {
      "spaces.list": () => ({ items: [marketing, fieldNotes] }),
      "jobs.list": () => ({ next: null, items: [] }),
      "jobs.recent": () => ({ next: null, items: [] }),
      "harnesses.list": () => ({ items: [] }),
      "apps.list": () => ({ items: [budget] }),
      "apps.home": (_input, ctx) => ({ appId: homes[ctx.space ?? ""] ?? null }),
    },
    // Opening an app's session stays pending, as a frame that is still loading.
    postJson: () => new Promise(() => {}),
  });
  // Every address the window shows, to catch a jump on the way.
  const visited: string[] = [];
  view.router.subscribe((state) => visited.push(`${state.location.pathname}${state.location.search}`));
  return { ...view, visited };
}

const tile = async (name: string) => {
  await screen.findAllByRole("link", { name });
  const found = document.querySelector<HTMLElement>(`a[data-rail-tile][aria-label="${name}"]`);
  if (!found) throw new Error(`no rail tile for ${name}`);
  return found;
};

const memoryPage = `/spaces/${fieldNotes.id}/memory`;
const homePage = `/spaces/${fieldNotes.id}/apps/app_budget`;

describe("double clicking a space on the rail", () => {
  beforeEach(() => {
    homes = { [fieldNotes.id]: "app_budget" };
    writePlace(owner.id, fieldNotes.id, { path: memoryPage, top: 0, atEnd: true });
  });
  afterEach(() => window.localStorage.clear());

  it("opens the space's Home app without stopping where the person left off", async () => {
    const { router, visited } = setup(`/spaces/${marketing.id}/jobs`);
    const user = userEvent.setup();
    const fieldTile = await tile("Field notes");
    await user.hover(fieldTile);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs`));
    // Give the hover's Home app answer time to arrive, as a person's pointer would.
    await new Promise((r) => setTimeout(r, 20));
    await user.dblClick(fieldTile);
    await waitFor(() => expect(router.state.location.pathname).toBe(homePage));
    await new Promise((r) => setTimeout(r, DOUBLE_CLICK_MS + 50));
    expect(router.state.location.pathname).toBe(homePage);
    expect(visited.some((path) => path.startsWith(memoryPage))).toBe(false);
  });

  it("does what a single click does when the space has no Home app", async () => {
    homes = {};
    const { router } = setup(`/spaces/${marketing.id}/jobs`);
    const user = userEvent.setup();
    const fieldTile = await tile("Field notes");
    await user.hover(fieldTile);
    await new Promise((r) => setTimeout(r, 20));
    await user.dblClick(fieldTile);
    await waitFor(() => expect(router.state.location.pathname).toBe(memoryPage));
  });

  it("leaves a single click resuming where the person was, after waiting for a second one", async () => {
    const { router, visited } = setup(`/spaces/${marketing.id}/jobs`);
    const user = userEvent.setup();
    const fieldTile = await tile("Field notes");
    await user.hover(fieldTile);
    await new Promise((r) => setTimeout(r, 20));
    await user.click(fieldTile);
    expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs`);
    await waitFor(() => expect(router.state.location.pathname).toBe(memoryPage));
    expect(visited.some((path) => path.startsWith(homePage))).toBe(false);
  });

  it("opens at once on a single click when both would land on the Home app", async () => {
    window.localStorage.clear();
    const { router } = setup(`/spaces/${marketing.id}/jobs`);
    const user = userEvent.setup();
    const fieldTile = await tile("Field notes");
    await user.hover(fieldTile);
    await new Promise((r) => setTimeout(r, 20));
    await user.click(fieldTile);
    expect(router.state.location.pathname).not.toBe(`/spaces/${marketing.id}/jobs`);
    await waitFor(() => expect(router.state.location.pathname).toBe(homePage));
  });

  it("keeps a tap on touch as it was: it opens at once", async () => {
    const { router } = setup(`/spaces/${marketing.id}/jobs`);
    const user = userEvent.setup();
    const fieldTile = await tile("Field notes");
    await user.pointer([{ keys: "[TouchA]", target: fieldTile }]);
    await waitFor(() => expect(router.state.location.pathname).toBe(memoryPage));
  });
});

describe("the space's Home app address", () => {
  beforeEach(() => {
    homes = { [fieldNotes.id]: "app_budget" };
    writePlace(owner.id, fieldNotes.id, { path: memoryPage, top: 0, atEnd: true });
  });
  afterEach(() => window.localStorage.clear());

  it("opens the Home app ahead of where the person left off", async () => {
    const { router } = setup(`/spaces/${fieldNotes.id}?home`);
    await waitFor(() => expect(router.state.location.pathname).toBe(homePage));
    expect(router.state.location.search).toBe("");
  });

  it("resumes as usual when there is no Home app", async () => {
    homes = {};
    const { router } = setup(`/spaces/${fieldNotes.id}?home`);
    await waitFor(() => expect(router.state.location.pathname).toBe(memoryPage));
  });
});
