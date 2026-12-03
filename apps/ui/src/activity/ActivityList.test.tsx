import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { dayLabel, SpaceActivity } from "./ActivityList";

const item = (id: string, at: Date, summary: string) => ({
  id,
  time: at.toISOString(),
  summary,
  outcome: "success",
});

describe("Activity", () => {
  it("names days in words", () => {
    const now = new Date(2026, 9, 25, 15, 0).getTime();
    expect(dayLabel(new Date(2026, 9, 25, 9, 0).toISOString(), now)).toBe("Today");
    expect(dayLabel(new Date(2026, 9, 24, 23, 0).toISOString(), now)).toBe("Yesterday");
  });

  it("groups by day and pages with Show more", async () => {
    const today = new Date();
    const yesterday = new Date(today.getTime() - 86_400_000);
    const older = new Date(today.getTime() - 3 * 86_400_000);
    let calls = 0;
    renderPage(<SpaceActivity spaceId="spc_1" />, {
      tools: {
        "activity.list": () =>
          calls++ === 0
            ? {
                items: [item("1", today, "Sam added a secret"), item("2", yesterday, "Kim edited a skill")],
                next: "c1",
              }
            : { items: [item("3", older, "Sam created an automation")], next: null },
      },
    });
    expect(await screen.findByText("Sam added a secret")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Today" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Yesterday" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(await screen.findByText("Sam created an automation")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
  });
});
