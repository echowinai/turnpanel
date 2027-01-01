import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { marketing, owner } from "../testing/fixtures";
import { renderPage, type ToolHandler } from "../testing/harness";
import { GettingStarted } from "./checklist";

const defaults = (over: Record<string, ToolHandler> = {}): Record<string, ToolHandler> => ({
  "machine.get": () => ({}),
  "people.list": () => ({ items: [{ id: owner.id }] }),
  "models.list": () => ({ items: [] }),
  "settings.get": () => ({ email: { configured: false } }),
  ...over,
});

/** Whether the item whose title holds `title` reads as done or to do. */
const state = (card: HTMLElement, title: string) => {
  const li = within(card)
    .getAllByRole("listitem")
    .find((x) => x.textContent?.includes(title));
  return li?.textContent?.match(/\((done|to do)\)/)?.[1];
};

beforeEach(() => window.localStorage.clear());

describe("the getting-started checklist", () => {
  it("ticks an item when its fact becomes true", async () => {
    renderPage(<GettingStarted space={marketing} />, {
      tools: defaults({
        "people.list": () => ({
          items: [{ id: owner.id }, { id: "usr_second" }],
        }),
        "models.list": () => ({
          items: [{ id: "provider/model", kind: "provider", state: "available" }],
        }),
      }),
    });
    const card = await screen.findByRole("region", { name: "Getting started" });
    expect(state(card, "Invite your team")).toBe("done");
    expect(state(card, "Add a model provider")).toBe("done");
  });

  it("shows the administration tasks", async () => {
    renderPage(<GettingStarted space={marketing} />, {
      tools: defaults(),
    });
    const card = await screen.findByRole("region", {
      name: "Getting started",
    });
    expect(state(card, "Invite your team")).toBe("to do");
    expect(state(card, "Add a model provider")).toBe("to do");
    expect(state(card, "Your space")).toBe("done");
    expect(card).toHaveTextContent(marketing.name);
    expect(state(card, "Check Health")).toBe("to do");
    expect(within(card).queryByText(/App SDK/)).toBeNull();
  });

  it("can be dismissed, and stays dismissed", async () => {
    renderPage(<GettingStarted space={marketing} />, { tools: defaults() });
    await userEvent.click(
      await screen.findByRole("button", { name: "Dismiss the getting-started checklist" }),
    );
    expect(screen.queryByRole("region", { name: "Getting started" })).toBeNull();
    expect(window.localStorage.getItem("turnpanel.checklist.dismissed")).toBe("1");
  });

  it("is not shown to someone who isn't an admin", async () => {
    renderPage(<GettingStarted space={marketing} />, {
      tools: defaults(),
      me: { id: "usr_m", role: "member" },
    });
    await screen.findByText("", {}, { timeout: 50 }).catch(() => undefined);
    expect(screen.queryByRole("region", { name: "Getting started" })).toBeNull();
  });
});
