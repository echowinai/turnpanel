import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { SpaceBackups } from "./BackupsSettings";
import { createFakeBackups } from "./fake";

const folder = {
  id: "fld_site",
  hostPath: "/Users/sam/Projects/site",
  mountName: "site",
  mode: "ro",
  addedBy: "usr_sam",
  addedAt: "2026-10-25T10:00:00Z",
};

function open(o: { spaceRole: "admin" | "member"; orgRole?: "owner" | "member"; path?: string }) {
  const fake = createFakeBackups({
    shares: {
      spc_marketing: [
        { shareId: folder.id, backup: false, name: folder.mountName, hostPath: folder.hostPath },
      ],
    },
  });
  renderPage(<SpaceBackups />, {
    space: { ...marketing, role: o.spaceRole },
    me: { id: "usr_priya", role: o.orgRole ?? "member" },
    tools: { "space.folders.list": () => ({ items: [folder] }), ...fake.tools },
    path: o.path ?? "/",
  });
  return { fake, user: userEvent.setup() };
}

describe("a space's Placement and backups", () => {
  it("tells a member to ask a space admin, and reads no restore points", async () => {
    const { fake } = open({ spaceRole: "member" });
    expect(await screen.findByText("Only space admins see this space's backups")).toBeInTheDocument();
    expect(screen.getByText(/Ask an admin of Marketing/)).toBeInTheDocument();
    expect(fake.calls).toEqual([]);
  });

  it("shows a space admin only this space's restore points, and opens one straight to its files", async () => {
    const { fake, user } = open({ spaceRole: "admin" });
    const rows = await screen.findAllByRole("button", { name: /^Restore point of/ });
    expect(rows).toHaveLength(3);
    expect(fake.calls.find((c) => c.name === "backups.snapshots.list")?.input).toEqual({
      spaceId: "spc_marketing",
    });
    // Only Marketing is listed in each, never the other spaces the restore point holds.
    expect(screen.queryByText(/Field notes/)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Settings, Backups" })).not.toBeInTheDocument();
    await user.click(rows[0] as HTMLElement);
    expect(await screen.findByRole("listbox", { name: "Files in the restore point" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Restore this space" })).toBeInTheDocument();
  });

  it("turns on Back up this folder for a shared host folder, off by default", async () => {
    const { fake, user } = open({ spaceRole: "admin" });
    const toggle = await screen.findByRole("switch", { name: "Back up /mnt/site" });
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).not.toBeChecked();
    const row = toggle.closest("li") as HTMLElement;
    expect(within(row).getByText("Not backed up")).toBeInTheDocument();
    await user.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(within(row).getByText("Backed up")).toBeInTheDocument();
    expect(fake.calls.find((c) => c.name === "backups.shares.set")?.input).toEqual({
      spaceId: "spc_marketing",
      shareId: "fld_site",
      backup: true,
    });
  });

  it("links an organization admin to where the organization's backups are set up", async () => {
    open({ spaceRole: "member", orgRole: "owner" });
    expect(await screen.findByRole("link", { name: "Settings, Backups" })).toHaveAttribute(
      "href",
      "/settings/backups",
    );
  });
});
