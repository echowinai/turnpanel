import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Space } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { SpaceVmSection } from "../recents/SpaceVmCard";
import { marketing, superSpace } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { VmActions, VmDot } from "./vm";

const Header = ({ space }: { space: Space }) => (
  <>
    <VmDot space={space} />
    <VmActions space={space} />
  </>
);

const admin = { ...marketing, role: "admin" as const, status: "running" as const };

describe("the VM bar under the space's name", () => {
  it("says the VM is running and pauses it only after asking", async () => {
    const calls: string[] = [];
    renderPage(<Header space={admin} />, {
      tools: {
        "jobs.list": () => ({ items: [], nextCursor: null }),
        "space.stop": () => {
          calls.push("stop");
          return { ok: true };
        },
      },
    });
    expect(screen.getByRole("img", { name: "Sandbox running" })).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Pause the sandbox" }));
    expect(calls).toEqual([]);
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(calls).toEqual(["stop"]));
  });

  it("offers Resume when the VM is paused, and nothing for Computer", async () => {
    const calls: string[] = [];
    renderPage(<Header space={{ ...admin, status: "stopped" }} />, {
      tools: {
        "jobs.list": () => ({ items: [], nextCursor: null }),
        "space.start": () => {
          calls.push("start");
          return { ok: true };
        },
      },
    });
    expect(screen.getByRole("img", { name: "Sandbox paused" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pause the sandbox" })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "Resume the sandbox" }));
    await waitFor(() => expect(calls).toEqual(["start"]));
  });

  it("has nothing to show for Computer", () => {
    renderPage(<Header space={{ ...superSpace, role: "admin" }} />, { tools: {} });
    expect(screen.queryByLabelText("Virtual machine")).not.toBeInTheDocument();
  });
});

describe("the space's VM widget", () => {
  it("shows its bars before the VM's first reading, never a waiting message", () => {
    renderPage(<SpaceVmSection space={admin} />, { tools: {} });
    const card = screen.getByLabelText("Marketing VM");
    expect(card).not.toHaveTextContent("Waiting");
    expect(screen.getByRole("meter", { name: /^CPU:/ })).toBeInTheDocument();
    expect(screen.getByRole("meter", { name: /^Disk:/ })).toBeInTheDocument();
  });
});
