import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { createFakeMove } from "./fake";
import { MovedFromNotice, SwitchSoonNotice } from "./MoveNotices";
import { MoveTakeover, movingDetails } from "./MoveTakeover";
import type { Move, MovingDetails } from "./types";

afterEach(() => window.localStorage.clear());

const target = {
  fingerprint: "SHA256:k3Y8",
  platform: "linux",
  arch: "x86_64",
  address: "studio-2.example.net",
  turnpanelVersion: "0.0.0-nightly.90",
};
const MOVE_ID = "mov_01JD4N6Y2Q8V3M0K5C7R9T1W2X";

function open(details: MovingDetails, initial: Partial<Move>, role: "owner" | "admin" | "member" = "owner") {
  const fake = createFakeMove({ ticks: 1000, initial, now: () => Date.now() });
  // The moving server doesn't answer `people.me`; `move.get` refuses anyone but the owner and admins.
  const getMove = fake.tools["move.get"];
  renderPage(<MoveTakeover details={details} />, {
    me: { id: "usr_sam", role },
    tools: {
      ...fake.tools,
      "people.me": () => {
        throw new ApiError("unavailable", "Moving", { reason: "moving", moveId: MOVE_ID });
      },
      "move.get": (input: unknown) => {
        if (role === "member") throw new ApiError("forbidden", "Only the owner and admins.");
        return getMove?.(input);
      },
    },
  });
  return { fake, user: userEvent.setup() };
}

describe("the source while moving and after", () => {
  it("reads the moving and moved answers of the source's API", () => {
    expect(
      movingDetails(new ApiError("unavailable", "Moving", { reason: "moving", moveId: "mov_1" })),
    ).toEqual({
      reason: "moving",
      moveId: "mov_1",
    });
    expect(
      movingDetails(
        new ApiError("not_found", "Gone", { reason: "moved", moveId: "mov_1", to: "studio-2.example.net" }),
      ),
    ).toEqual({ reason: "moved", moveId: "mov_1", to: "studio-2.example.net" });
    expect(movingDetails(new ApiError("unavailable", "Down"))).toBeNull();
  });

  it("shows the switch's steps while the source is quiet", async () => {
    open(
      { reason: "moving", moveId: MOVE_ID },
      {
        state: "switching",
        target,
        steps: [{ step: "quiescing", at: new Date().toISOString(), ok: true }],
      },
    );
    expect(await screen.findByRole("heading", { name: "Moving to another machine" })).toBeInTheDocument();
    const steps = await screen.findByRole("list", { name: "Switch progress" });
    expect(within(steps).getByText(/Pausing jobs/)).toHaveTextContent(", done");
    expect(within(steps).getByText(/Copying the last changes/)).toHaveTextContent(", now");
  });

  it("says where it moved, with Undo and Finish for the owner", async () => {
    const { user, fake } = open(
      { reason: "moved", moveId: MOVE_ID, to: "studio-2.example.net" },
      {
        state: "switched",
        target,
        switchedAt: new Date().toISOString(),
        undoUntil: new Date(Date.now() + 3600_000).toISOString(),
      },
    );
    expect(await screen.findByRole("heading", { name: "This organization moved" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Go to studio-2\.example\.net/ })).toHaveAttribute(
      "href",
      "https://studio-2.example.net",
    );
    await user.click(await screen.findByRole("button", { name: "Finish now" }));
    const dialog = await screen.findByRole("dialog", { name: "Finish the move now?" });
    await user.click(within(dialog).getByRole("button", { name: "Finish now" }));
    expect(fake.calls.some((c) => c.path === "/api/v1/tools/move.finish")).toBe(true);
  });

  it("deletes the set-aside data after finishing, with the organization's name typed", async () => {
    const { user, fake } = open(
      { reason: "moved", moveId: MOVE_ID, to: "studio-2.example.net" },
      {
        state: "finished",
        target,
      },
    );
    await user.click(await screen.findByRole("button", { name: "Delete the old data" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete the old data?" });
    const confirm = within(dialog).getByRole("button", { name: "Delete the old data" });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Type the organization's name/), "Northwind Studio");
    await user.click(confirm);
    expect(await screen.findByText(/Deleted 12\.6 GB of old data/)).toBeInTheDocument();
    expect(fake.calls.find((c) => c.path === "/api/v1/tools/move.cleanup")?.input).toEqual({
      moveId: MOVE_ID,
      confirmName: "Northwind Studio",
    });
  });

  it("shows members where it went, without the owner's actions", async () => {
    open(
      { reason: "moved", moveId: MOVE_ID, to: "studio-2.example.net" },
      { state: "switched", target },
      "member",
    );
    expect(await screen.findByRole("heading", { name: "This organization moved" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo the move" })).not.toBeInTheDocument();
    expect(screen.getByText(/sign in there once more/)).toBeInTheDocument();
  });

  it("gives the app back when the switch rolled back", async () => {
    open({ reason: "moving", moveId: MOVE_ID }, { state: "rolled_back", target });
    expect(
      await screen.findByRole("heading", { name: "The organization runs here again" }),
    ).toBeInTheDocument();
  });
});

describe("the notices", () => {
  it("tells everyone the switch is coming", () => {
    renderPage(<SwitchSoonNotice at="2030-01-15T14:00:00.000Z" />);
    expect(screen.getByRole("region", { name: "Moving to another machine" })).toHaveTextContent(
      /moves to another machine .* It will be unavailable for a few minutes\./,
    );
  });

  it("tells admins on the new machine what to check, and can be dismissed", async () => {
    let dismissed = 0;
    renderPage(
      <MovedFromNotice
        from={{
          source: "https://northwind.example.net",
          at: new Date().toISOString(),
          settings: ["HTTPS certificate"],
        }}
        onDismiss={() => {
          dismissed += 1;
        }}
      />,
    );
    const notice = screen.getByRole("region", { name: "Moved from another machine" });
    expect(notice).toHaveTextContent(/Check the settings that belong to a machine: HTTPS certificate\./);
    await userEvent.setup().click(within(notice).getByRole("button", { name: "Dismiss" }));
    expect(dismissed).toBe(1);
  });
});
