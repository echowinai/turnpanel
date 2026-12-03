import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { makeJob, marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { BrowserPage } from "./BrowserPage";

describe("the Browser page", () => {
  it("links to the Browser settings, without asking for app data", async () => {
    const sites = vi.fn(() => ({ sites: [] }));
    renderPage(<BrowserPage />, {
      route: "/spaces/:spaceId/browser",
      path: `/spaces/${marketing.id}/browser`,
      tools: {
        "browser.sites": sites,
        "jobs.list": () => ({ items: [makeJob({ id: "job_1", title: "Find the plus plan" })], next: null }),
        "people.list": () => ({ items: [], next: null }),
      },
    });
    expect(await screen.findByRole("link", { name: "Browser settings" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Browser settings" })).toHaveAttribute(
      "href",
      `/spaces/${marketing.id}/settings/browser`,
    );
    expect(screen.queryByText("App data")).toBeNull();
    expect(sites).not.toHaveBeenCalled();
  });
});
