import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { BrowserSettings } from "./BrowserSettings";

describe("the Browser settings", () => {
  it("lists the browser's app data as soon as it opens and lets an admin clear one site or everything", async () => {
    const sites = vi.fn(() => ({ sites: [{ domain: "crm.example.org", cookies: 3 }] }));
    const clear = vi.fn(() => ({ cleared: "site" }));
    renderPage(<BrowserSettings />, {
      route: "/spaces/:spaceId/settings/browser",
      path: `/spaces/${marketing.id}/settings/browser`,
      tools: { "browser.sites": sites, "browser.clearData": clear },
    });
    expect(await screen.findByRole("heading", { name: "App data" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show app data" })).toBeNull();
    const list = await screen.findByRole("list", { name: "App data" });
    expect(within(list).getByText("crm.example.org")).toBeInTheDocument();
    expect(within(list).getByText("3 cookies")).toBeInTheDocument();
    await userEvent.click(within(list).getByRole("button", { name: "Clear crm.example.org" }));
    expect(clear).toHaveBeenCalledWith(
      { scope: "site", origin: "https://crm.example.org" },
      expect.anything(),
    );
    await userEvent.click(screen.getByRole("button", { name: "Clear everything" }));
    await userEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Clear everything" }),
    );
    expect(clear).toHaveBeenCalledWith({ scope: "all" }, expect.anything());
  });
});
