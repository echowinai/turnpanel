import { describe, expect, it } from "vitest";
import { dayGroup, popupRoute } from "./notify";

describe("popupRoute", () => {
  const needsYou = { type: "needs_you", link: { route: "/spaces/spc_a/jobs/job_1?request=q_1" } };

  it("pops up a job that needs you while you look at another job", () => {
    expect(popupRoute(needsYou, "/spaces/spc_a/jobs/job_2", true)).toBe(
      "/spaces/spc_a/jobs/job_1?request=q_1",
    );
  });

  it("stays quiet on that job's own page, with pop-ups off, and for other kinds", () => {
    expect(popupRoute(needsYou, "/spaces/spc_a/jobs/job_1", true)).toBeNull();
    expect(popupRoute(needsYou, "/spaces/spc_a/jobs/job_2", false)).toBeNull();
    expect(popupRoute({ ...needsYou, type: "job_finished" }, "/", true)).toBeNull();
    expect(popupRoute({ type: "needs_you", link: { route: "//elsewhere.example" } }, "/", true)).toBeNull();
  });
});

describe("dayGroup", () => {
  const now = new Date(2026, 10, 20, 9, 0);

  it("puts the last two days under Today and Yesterday, the week under its weekday, the rest under Earlier", () => {
    expect(dayGroup(new Date(2026, 10, 20, 0, 5).toISOString(), now)).toBe("Today");
    expect(dayGroup(new Date(2026, 10, 19, 23, 50).toISOString(), now)).toBe("Yesterday");
    expect(dayGroup(new Date(2026, 10, 16, 12, 0).toISOString(), now)).toBe(
      new Date(2026, 10, 16).toLocaleDateString(undefined, { weekday: "long" }),
    );
    expect(dayGroup(new Date(2026, 10, 13, 12, 0).toISOString(), now)).toBe("Earlier");
  });
});
