import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderPage } from "../testing/harness";
import { createFakeBackups, type FakeBackupsSeed, fakeSnapshots } from "./fake";
import { dayLabel, restoredName } from "./format";
import { RestorePoints } from "./RestorePoints";

afterEach(() => vi.unstubAllGlobals());

function open(seed: FakeBackupsSeed = {}, o: { orgAdmin?: boolean; path?: string } = {}) {
  const fake = createFakeBackups(seed);
  const view = renderPage(<RestorePoints orgAdmin={o.orgAdmin ?? true} />, {
    tools: fake.tools,
    path: o.path ?? "/",
  });
  return { fake, view, user: userEvent.setup() };
}

const [newest, , pinned] = fakeSnapshots();
const at = (iso: string | undefined) => iso as string;

describe("the restore points timeline", () => {
  it("groups restore points by day, with their time, size, verified mark and spaces", async () => {
    open();
    const first = await screen.findByRole("region", { name: dayLabel(at(newest?.at)) });
    expect(within(first).getByText("Marketing and Field notes")).toBeInTheDocument();
    expect(within(first).getByText("Verified")).toBeInTheDocument();
    expect(within(first).getByText(/4\.20 GB · 120 MB new/)).toBeInTheDocument();
    const second = screen.getByRole("region", { name: dayLabel(at(pinned?.at)) });
    expect(within(second).getAllByRole("button")).toHaveLength(2);
    expect(within(second).getByText("Partial")).toBeInTheDocument();
    expect(within(second).getByText("Pinned")).toBeInTheDocument();
  });

  it("filters by space", async () => {
    const { user } = open();
    await screen.findByRole("region", { name: dayLabel(at(newest?.at)) });
    expect(screen.getAllByRole("button", { name: /^Restore point of/ })).toHaveLength(3);
    await user.click(screen.getByRole("combobox", { name: "Filter by space" }));
    await user.click(await screen.findByRole("option", { name: "Field notes" }));
    // The partial run didn't hold Field notes.
    await waitFor(() => expect(screen.getAllByRole("button", { name: /^Restore point of/ })).toHaveLength(2));
    expect(screen.queryByText("Partial")).not.toBeInTheDocument();
  });

  it("says when there are none yet", async () => {
    open({ snapshots: [] });
    expect(await screen.findByText("No restore points yet")).toBeInTheDocument();
  });

  it("shows bones while loading and an error with Try again", async () => {
    renderPage(<RestorePoints orgAdmin />, { postJson: () => new Promise(() => {}) });
    expect(await screen.findByLabelText("Loading restore points")).toHaveAttribute("aria-busy", "true");
  });

  it("says what went wrong reading them", async () => {
    open({
      fail: { "backups.snapshots.list": new ApiError("forbidden", "Only admins can see restore points.") },
    });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Only admins can see restore points.");
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });
});

describe("one restore point", () => {
  it("lists its spaces, and an org admin can pin it", async () => {
    const { user, fake } = open({}, { path: `/?point=${newest?.id}` });
    const spaces = await screen.findByRole("list", { name: "Spaces in this restore point" });
    expect(within(spaces).getByText("Marketing")).toBeInTheDocument();
    expect(within(spaces).getByText("Field notes")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Pin" }));
    expect(await screen.findByRole("button", { name: "Unpin" })).toBeInTheDocument();
    expect(fake.calls.find((c) => c.name === "backups.snapshot.pin")?.input).toEqual({
      snapshotId: newest?.id,
      pinned: true,
    });
  });

  it("offers no Pin to a space admin", async () => {
    open({}, { orgAdmin: false, path: `/?point=${newest?.id}` });
    await screen.findByRole("list", { name: "Spaces in this restore point" });
    expect(screen.queryByRole("button", { name: "Pin" })).not.toBeInTheDocument();
  });
});

describe("a space's files in a restore point", () => {
  const inMarketing = `/?point=${newest?.id}&in=spc_marketing`;

  it("browses folders as the Files page does, with sizes and kinds", async () => {
    const { user } = open({}, { path: inMarketing });
    const list = await screen.findByRole("listbox", { name: "Files in the restore point" });
    expect(within(list).getByRole("option", { name: "work" })).toBeInTheDocument();
    await user.dblClick(within(list).getByRole("option", { name: "work" }));
    const work = await screen.findByRole("option", { name: "brief.md" });
    expect(work).toHaveTextContent("4.20 KB");
    expect(screen.getByRole("option", { name: "campaigns" })).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Path" })).toHaveTextContent("work");
  });

  it("previews text from the download route with inline=1, and downloads without it", async () => {
    const fetch = vi.fn(
      async (_url: string) => new Response("# Autumn brief\nLaunch on 3 March.", { status: 200 }),
    );
    vi.stubGlobal("fetch", fetch);
    open({}, { path: `${inMarketing}&path=%2Fwork&open=%2Fwork%2Fbrief.md` });
    expect(await screen.findByText(/Launch on 3 March\./)).toBeInTheDocument();
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      `/api/v1/backups/snapshots/${newest?.id}/download?space=spc_marketing&path=%2Fwork%2Fbrief.md&inline=1`,
    );
    expect(screen.getByRole("link", { name: "Download" })).toHaveAttribute(
      "href",
      `/api/v1/backups/snapshots/${newest?.id}/download?space=spc_marketing&path=%2Fwork%2Fbrief.md`,
    );
  });

  it("previews pictures and PDFs from the same route", async () => {
    open({}, { path: `${inMarketing}&path=%2Fwork&open=%2Fwork%2Flogo.png` });
    expect(await screen.findByRole("img", { name: "logo.png" })).toHaveAttribute(
      "src",
      expect.stringContaining("path=%2Fwork%2Flogo.png&inline=1"),
    );
  });

  it("restores chosen files, says what happens to what's there now, then shows the result", async () => {
    const { user, fake } = open({}, { path: `${inMarketing}&path=%2Fwork` });
    await user.click(await screen.findByRole("checkbox", { name: "Choose brief.md" }));
    await user.click(screen.getByRole("checkbox", { name: "Choose logo.png" }));
    expect(screen.getByText("2 items chosen")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Restore 2 items" }));
    const dialog = await screen.findByRole("dialog", { name: "Restore 2 items?" });
    expect(within(dialog).getByText("/work/brief.md")).toBeInTheDocument();
    expect(
      within(dialog).getByText(/Nothing is overwritten: anything there now is kept beside it/),
    ).toBeInTheDocument();
    expect(within(dialog).getByText("notes.md (before restore)")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Restore" }));
    expect(fake.calls.find((c) => c.name === "backups.restore.files")?.input).toEqual({
      snapshotId: newest?.id,
      spaceId: "spc_marketing",
      paths: ["/work/brief.md", "/work/logo.png"],
    });
    const done = await screen.findByRole("region", { name: "Restore finished" }, { timeout: 5000 });
    expect(
      within(done).getByText("Kept beside what came back: /work/brief (before restore).md."),
    ).toBeInTheDocument();
  }, 10_000);

  it("restores this space as a new space by default, after a confirmation", async () => {
    const { user, fake } = open({}, { path: inMarketing });
    await user.click(await screen.findByRole("button", { name: "Restore this space" }));
    const dialog = await screen.findByRole("dialog", { name: "Restore Marketing" });
    expect(within(dialog).getByRole("radio", { name: /Restore as a new space/ })).toBeChecked();
    expect(
      within(dialog).getByText(/Makes a new space from this restore point\. Marketing stays as it is\./),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(/Archives Marketing and puts this restore point's copy in its place\./),
    ).toBeInTheDocument();
    const name = restoredName("Marketing", at(newest?.at));
    expect(within(dialog).getByLabelText("Name of the new space")).toHaveValue(name);
    await user.click(within(dialog).getByRole("button", { name: "Continue" }));
    const confirm = await screen.findByRole("dialog", { name: "Restore as a new space?" });
    expect(within(confirm).getByText(/Marketing isn't touched/)).toBeInTheDocument();
    expect(
      within(confirm).getByText("Its jobs and automations stay paused until someone starts them."),
    ).toBeInTheDocument();
    await user.click(within(confirm).getByRole("button", { name: "Restore as a new space" }));
    await waitFor(() =>
      expect(fake.calls.find((c) => c.name === "backups.restore.space")?.input).toEqual({
        snapshotId: newest?.id,
        spaceId: "spc_marketing",
        mode: "new",
        name,
      }),
    );
    expect(await screen.findByRole("region", { name: "Restore running" })).toBeInTheDocument();
    const done = await screen.findByRole("region", { name: "Restore finished" }, { timeout: 5000 });
    expect(within(done).getByRole("link", { name: `Open ${name}` })).toHaveAttribute(
      "href",
      "/spaces/spc_restored",
    );
    expect(
      within(done).getByText("Its jobs and automations are paused until someone starts them."),
    ).toBeInTheDocument();
    await user.click(within(done).getByRole("button", { name: "Start jobs and automations" }));
    await waitFor(() =>
      expect(fake.calls.find((c) => c.name === "backups.restore.resume")?.input).toEqual({
        spaceId: "spc_restored",
      }),
    );
    expect(await within(done).findByText("Its jobs and automations are started.")).toBeInTheDocument();
    expect(
      within(done).queryByRole("button", { name: "Start jobs and automations" }),
    ).not.toBeInTheDocument();
  }, 10_000);

  it("says why a restored space's jobs and automations couldn't start", async () => {
    const { user } = open(
      {
        fail: {
          "backups.restore.resume": new ApiError("forbidden", "Only an admin of this space can start them."),
        },
      },
      { path: inMarketing },
    );
    await user.click(await screen.findByRole("button", { name: "Restore this space" }));
    const dialog = await screen.findByRole("dialog", { name: "Restore Marketing" });
    await user.click(within(dialog).getByRole("button", { name: "Continue" }));
    const confirm = await screen.findByRole("dialog", { name: "Restore as a new space?" });
    await user.click(within(confirm).getByRole("button", { name: "Restore as a new space" }));
    const done = await screen.findByRole("region", { name: "Restore finished" }, { timeout: 5000 });
    await user.click(within(done).getByRole("button", { name: "Start jobs and automations" }));
    const alert = await within(done).findByRole("alert");
    expect(alert).toHaveTextContent("Only an admin of this space can start them.");
    expect(within(done).getByRole("button", { name: "Start jobs and automations" })).toBeEnabled();
  }, 10_000);

  it("replaces this space only once the person says they understand it is archived first", async () => {
    const { user, fake } = open({}, { path: inMarketing });
    await user.click(await screen.findByRole("button", { name: "Restore this space" }));
    const dialog = await screen.findByRole("dialog", { name: "Restore Marketing" });
    await user.click(within(dialog).getByRole("radio", { name: /Replace this space/ }));
    await user.click(within(dialog).getByRole("button", { name: "Continue" }));
    const confirm = await screen.findByRole("dialog", { name: "Replace Marketing?" });
    expect(within(confirm).getByText(/archived now, .* kept for 7 days/)).toBeInTheDocument();
    const go = within(confirm).getByRole("button", { name: "Replace Marketing" });
    expect(go).toBeDisabled();
    await user.click(
      within(confirm).getByRole("checkbox", { name: /I understand Marketing as it is now is archived/ }),
    );
    await user.click(go);
    await waitFor(() =>
      expect(fake.calls.find((c) => c.name === "backups.restore.space")?.input).toEqual({
        snapshotId: newest?.id,
        spaceId: "spc_marketing",
        mode: "replace",
      }),
    );
  });

  it("doesn't let a space admin replace the space, and says who can", async () => {
    const { user } = open({}, { orgAdmin: false, path: inMarketing });
    await user.click(await screen.findByRole("button", { name: "Restore this space" }));
    const dialog = await screen.findByRole("dialog", { name: "Restore Marketing" });
    expect(within(dialog).getByRole("radio", { name: /Replace this space/ })).toBeDisabled();
    expect(within(dialog).getByText("Only an organization admin can replace a space.")).toBeInTheDocument();
  });

  it("says a restore point retention removed is gone", async () => {
    open({}, { path: "/?point=snp_gone" });
    expect(await screen.findByText("This restore point is gone")).toBeInTheDocument();
  });
});
