import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { fieldNotes, makeJob, marketing, owner } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { SpacePanel } from "./SpacePanel";

const PRIYA = "usr_01j000000000000000000priya";

const JOBS = [
  makeJob({ id: "job_mine", title: "My plan", updatedAt: "2026-10-21T09:00:00.000Z" }),
  makeJob({
    id: "job_theirs",
    title: "Their plan",
    ownerId: PRIYA,
    createdBy: { type: "person", id: PRIYA },
    updatedAt: "2026-10-20T09:00:00.000Z",
  }),
  makeJob({
    id: "job_nightly",
    title: "Nightly digest",
    ownerId: "space",
    createdBy: { type: "automation", id: "aut_nightly" },
    updatedAt: "2026-10-19T09:00:00.000Z",
  }),
];

function setup(people: boolean) {
  return renderPage(<SpacePanel space={marketing} />, {
    tools: {
      "spaces.list": () => ({ items: [marketing, fieldNotes] }),
      "rail.layout.get": () => ({ order: [], more: [] }),
      "jobs.list": () => ({ next: null, items: JOBS }),
      "apps.list": () => ({ items: [] }),
      "skills.find": () => ({ items: [] }),
      "harnesses.list": () => ({ items: [{ id: "pi", label: "Pi", capabilities: { compaction: true } }] }),
      "people.inSpace": () => {
        if (!people) return new Error("not yet");
        return {
          items: [
            { id: owner.id, name: "Sam Rivera", image: null },
            { id: PRIYA, name: "Priya Nair", image: null },
          ],
        };
      },
    },
    route: "/spaces/:spaceId/*",
    path: `/spaces/${marketing.id}/jobs`,
    me: { id: owner.id, role: owner.role },
  });
}

describe("the owner mark on a job row", () => {
  it("shows each job's owner as a small labelled face, an automation's space jobs as a bolt", async () => {
    setup(true);
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    const byTitle = (title: string) =>
      within(panel)
        .getByRole("link", { name: new RegExp(`^${title}`) })
        .closest("[data-job-row]") as HTMLElement;
    await within(panel).findByRole("link", { name: /^Their plan/ });
    const their = byTitle("Their plan").querySelector("[data-job-owner]") as HTMLElement;
    expect(their).toHaveAttribute("data-job-owner", PRIYA);
    expect(their).toHaveAttribute("title", "Started by Priya Nair");
    expect(their).toHaveTextContent("PN");
    const mine = byTitle("My plan").querySelector("[data-job-owner]") as HTMLElement;
    expect(mine).toHaveAttribute("title", "Started by you");
    const nightly = byTitle("Nightly digest").querySelector("[data-job-owner]") as HTMLElement;
    expect(nightly).toHaveAttribute("title", "Runs as the space (automation)");
  });

  it("draws no face until the people are known, rather than a wrong one", async () => {
    setup(false);
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    await within(panel).findByRole("link", { name: /^Their plan/ });
    const theirs = within(panel)
      .getByRole("link", { name: /^Their plan/ })
      .closest("[data-job-row]") as HTMLElement;
    expect(theirs.querySelector("[data-job-owner]")).toBeNull();
  });
});
