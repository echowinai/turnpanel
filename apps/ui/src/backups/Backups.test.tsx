import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { fieldNotes, marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { BackupsSection } from "./BackupsSettings";
import {
  createFakeBackups,
  FAKE_RECOVERY_KEY,
  type FakeBackupsSeed,
  fakeManagedTarget,
  fakeTarget,
} from "./fake";

const spaces = { "spaces.list": () => ({ items: [marketing, fieldNotes] }) };

function open(seed: FakeBackupsSeed = {}, me?: { id: string; role: "owner" | "admin" | "member" }) {
  const fake = createFakeBackups(seed);
  const view = renderPage(<BackupsSection />, {
    tools: { ...spaces, ...fake.tools },
    ...(me ? { me } : {}),
  });
  return { fake, view, user: userEvent.setup() };
}

const card = (name: string) => screen.findByRole("listitem", { name });

describe("Settings > Backups: places to back up to", () => {
  it("shows bones while the list loads", async () => {
    renderPage(<BackupsSection />, {
      tools: { ...spaces, "backups.targets.list": () => new Promise(() => {}) },
    });
    expect(await screen.findByLabelText("Loading places to back up to")).toHaveAttribute("aria-busy", "true");
  });

  it("says nothing is backed up yet and offers to add a place", async () => {
    const { user } = open({ targets: [], snapshots: [] });
    expect(await screen.findByText("Nothing is backed up yet")).toBeInTheDocument();
    expect(await screen.findByText("No restore points yet")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Add a place to back up to" }));
    expect(await screen.findByRole("dialog", { name: "Add a place to back up to" })).toBeInTheDocument();
  });

  it("says what went wrong reading the list, with Try again", async () => {
    const { user, fake } = open({
      fail: {
        "backups.targets.list": new ApiError(
          "unavailable",
          "Can't reach TurnPanel. Check that it's running.",
        ),
      },
    });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Can't reach TurnPanel");
    const before = fake.calls.filter((c) => c.name === "backups.targets.list").length;
    await user.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(fake.calls.filter((c) => c.name === "backups.targets.list").length).toBeGreaterThan(before),
    );
  });

  it("shows each target's state and plan", async () => {
    open();
    const t = await card("Studio R2");
    expect(within(t).getByText("Backed up")).toBeInTheDocument();
    expect(within(t).getByText("14.0 GB")).toBeInTheDocument();
    expect(within(t).getByText(/r2\.example\.test · northwind-backups\/studio/)).toBeInTheDocument();
    expect(
      await within(t).findByText(/Every day at 02:30 · Keeps 14 daily, 8 weekly · All spaces/),
    ).toBeInTheDocument();
  });

  it("warns when the health check does, and says which files it couldn't read", async () => {
    open({
      targets: [
        fakeTarget({
          state: {
            ...fakeTarget().state,
            health: "warn",
            healthMessage: "The newest restore point is 3 days old.",
            unreadable: ["/space/apps/ledger/db.sqlite"],
          },
        }),
      ],
    });
    const t = await card("Studio R2");
    expect(within(t).getByText("Behind")).toBeInTheDocument();
    expect(within(t).getByText("The newest restore point is 3 days old.")).toBeInTheDocument();
    expect(within(t).getByText("1 file couldn't be read")).toBeInTheDocument();
    expect(within(t).getByText("/space/apps/ledger/db.sqlite")).toBeInTheDocument();
  });

  it("shows a managed target locked with its note: no Edit, no Remove, a managed plan", async () => {
    const { user } = open({ targets: [fakeManagedTarget()] });
    const t = await card("Managed backups");
    expect(within(t).getByText("Managed")).toBeInTheDocument();
    expect(
      within(t).getByText(/Kept by your hosting plan\. .* It can't be changed or removed here\./),
    ).toBeInTheDocument();
    expect(await within(t).findByText("Managed by the machine's configuration")).toBeInTheDocument();
    expect(within(t).queryByRole("button", { name: "Change plan" })).not.toBeInTheDocument();
    await user.click(within(t).getByRole("button", { name: "More for Managed backups" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /Check the connection/ })).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: /Edit/ })).not.toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: /Remove/ })).not.toBeInTheDocument();
    // Back up now still works for a managed target.
    expect(within(t).getByRole("button", { name: "Back up now" })).toBeInTheDocument();
  });

  it("backs up now with live progress, and Cancel stops it", async () => {
    const { user, fake } = open({ ticks: 5 });
    const t = await card("Studio R2");
    await user.click(within(t).getByRole("button", { name: "Back up now" }));
    const running = await within(t).findByRole("region", { name: "Backup running" });
    expect(within(t).getByText("Backing up now")).toBeInTheDocument();
    expect(await within(running).findByText(/of 4,000 files, .* of 400 MB/)).toBeInTheDocument();
    expect(within(running).getByRole("meter", { name: "Backup progress" })).toBeInTheDocument();
    await user.click(within(running).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(within(t).queryByRole("region", { name: "Backup running" })).not.toBeInTheDocument(),
    );
    expect(fake.calls.some((c) => c.name === "backups.runs.cancel")).toBe(true);
    expect(within(t).getByRole("button", { name: "Back up now" })).toBeInTheDocument();
  });

  it("removes a target only once its name is typed, and says the backups stay in the bucket", async () => {
    const { user, fake } = open();
    const t = await card("Studio R2");
    await user.click(within(t).getByRole("button", { name: "More for Studio R2" }));
    await user.click(await screen.findByRole("menuitem", { name: /Remove/ }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Studio R2?" });
    expect(within(dialog).getByText(/The backups stay in the bucket/)).toBeInTheDocument();
    const remove = within(dialog).getByRole("button", { name: "Remove" });
    expect(remove).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Type Studio R2 to confirm"), "Studio R2");
    await user.click(remove);
    await waitFor(() => expect(fake.calls.some((c) => c.name === "backups.targets.remove")).toBe(true));
    expect(fake.calls.find((c) => c.name === "backups.targets.remove")?.input).toEqual({
      targetId: "bkt_r2",
      confirmName: "Studio R2",
    });
    expect(await screen.findByText("Nothing is backed up yet")).toBeInTheDocument();
  });

  it("edits a target, keeping the saved secret when the field is left empty", async () => {
    const { user, fake } = open();
    const t = await card("Studio R2");
    await user.click(within(t).getByRole("button", { name: "More for Studio R2" }));
    await user.click(await screen.findByRole("menuitem", { name: /Edit/ }));
    const dialog = await screen.findByRole("dialog", { name: "Edit Studio R2" });
    expect(within(dialog).getByLabelText(/Bucket/)).toHaveValue("northwind-backups");
    const name = within(dialog).getByLabelText(/^Name/);
    await user.clear(name);
    await user.type(name, "Studio archive");
    await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fake.calls.some((c) => c.name === "backups.targets.update")).toBe(true));
    const sent = fake.calls.find((c) => c.name === "backups.targets.update")?.input as Record<
      string,
      unknown
    >;
    expect(sent).toMatchObject({ targetId: "bkt_r2", name: "Studio archive" });
    expect(sent).not.toHaveProperty("secretAccessKey");
    // The bucket and prefix stay: the tool doesn't take them.
    expect(sent).not.toHaveProperty("bucket");
    expect(sent).not.toHaveProperty("prefix");
  });
});

async function fillTarget(
  user: ReturnType<typeof userEvent.setup>,
  dialog: HTMLElement,
  bucket: string,
  prefix = "",
) {
  await user.type(within(dialog).getByLabelText(/^Name/), "Studio B2");
  await user.type(within(dialog).getByLabelText(/^Endpoint/), "https://s3.example.com");
  await user.type(within(dialog).getByLabelText(/^Bucket/), bucket);
  if (prefix) await user.type(within(dialog).getByLabelText(/^Folder in the bucket/), prefix);
  await user.type(within(dialog).getByLabelText(/^Access key ID/), "AKEXAMPLE0002");
  await user.type(within(dialog).getByLabelText(/^Secret access key/), "example-secret");
}

describe("adding a place to back up to", () => {
  it("shows the connection check when it fails, then the recovery key, which can't be closed until it is saved", async () => {
    const { user, fake } = open();
    await user.click(await screen.findByRole("button", { name: "Add a place to back up to" }));
    let dialog = await screen.findByRole("dialog", { name: "Add a place to back up to" });
    await fillTarget(user, dialog, "missing-bucket");
    await user.click(within(dialog).getByRole("button", { name: "Check and add" }));
    const checks = await within(dialog).findByRole("list", { name: "Connection check" });
    expect(within(checks).getByText("Reach the bucket")).toHaveTextContent("failed");
    expect(within(checks).getByText(/missing-bucket doesn't exist/)).toBeInTheDocument();

    const bucket = within(dialog).getByLabelText(/^Bucket/);
    await user.clear(bucket);
    await user.type(bucket, "studio-b2");
    await user.click(within(dialog).getByRole("button", { name: "Check and add" }));
    dialog = await screen.findByRole("dialog", { name: "Save your recovery key" });
    const words = within(dialog).getByRole("list", { name: "Recovery key" });
    expect(within(words).getAllByRole("listitem")).toHaveLength(24);
    expect(words).toHaveTextContent(FAKE_RECOVERY_KEY.split(" ")[0] as string);
    expect(within(dialog).getByRole("button", { name: "Download recovery key" })).toBeInTheDocument();

    const done = within(dialog).getByRole("button", { name: "Done" });
    expect(done).toBeDisabled();
    // Escape doesn't lose the words before they are saved.
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "Save your recovery key" })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("checkbox", { name: /I've saved it/ }));
    expect(done).toBeEnabled();
    await user.click(done);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await card("Studio B2")).toBeInTheDocument();
    expect(
      fake.calls.find(
        (c) => c.name === "backups.targets.add" && (c.input as { bucket: string }).bucket === "studio-b2",
      )?.input,
    ).toMatchObject({
      name: "Studio B2",
      endpoint: "https://s3.example.com",
      pathStyle: false,
      accessKeyId: "AKEXAMPLE0002",
      secretAccessKey: "example-secret",
    });
  });

  it("asks for the password of backups already in the bucket, and joins them without a new key", async () => {
    const { user, fake } = open();
    await user.click(await screen.findByRole("button", { name: "Add a place to back up to" }));
    const dialog = await screen.findByRole("dialog", { name: "Add a place to back up to" });
    await fillTarget(user, dialog, "studio-b2", "existing");
    await user.click(within(dialog).getByRole("button", { name: "Check and add" }));
    expect(await within(dialog).findByText("This place already holds TurnPanel backups")).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText("Recovery key or password"), "an old example password");
    await user.click(within(dialog).getByRole("button", { name: "Use these backups" }));
    expect(await within(dialog).findByText(/using the backups already in that bucket/)).toBeInTheDocument();
    expect(within(dialog).queryByRole("list", { name: "Recovery key" })).not.toBeInTheDocument();
    expect(fake.calls.filter((c) => c.name === "backups.targets.add").at(-1)?.input).toMatchObject({
      existingPassword: "an old example password",
    });
  });
});

describe("the plan", () => {
  it("changes the schedule to every 6 hours, the retention, and the spaces", async () => {
    const { user, fake } = open();
    const t = await card("Studio R2");
    await user.click(await within(t).findByRole("button", { name: "Change plan" }));
    const dialog = await screen.findByRole("dialog", { name: "Plan for Studio R2" });
    expect(within(dialog).getByText("In the node's time zone, Europe/Lisbon.")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("radio", { name: "Hourly" }));
    await user.click(within(dialog).getByRole("combobox", { name: "Every" }));
    await user.click(await screen.findByRole("option", { name: "6 hours" }));
    const monthly = within(dialog).getByLabelText("Monthly");
    await user.clear(monthly);
    await user.type(monthly, "6");
    await user.click(within(dialog).getByRole("radio", { name: /Chosen spaces/ }));
    expect(within(dialog).getByText("Choose at least one space.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Save plan" })).toBeDisabled();
    await user.click(within(dialog).getByRole("checkbox", { name: "Marketing" }));
    await user.click(within(dialog).getByRole("button", { name: "Save plan" }));
    await waitFor(() => expect(fake.calls.some((c) => c.name === "backups.plan.set")).toBe(true));
    expect(fake.calls.find((c) => c.name === "backups.plan.set")?.input).toEqual({
      targetId: "bkt_r2",
      enabled: true,
      schedule: { kind: "hourly", every: 6 },
      retention: { daily: 14, weekly: 8, monthly: 6 },
      scope: { spaces: ["spc_marketing"] },
    });
    expect(
      await within(t).findByText(/Every 6 hours · Keeps 14 daily, 8 weekly, 6 monthly · Marketing/),
    ).toBeInTheDocument();
  });

  it("won't save a plan that keeps nothing", async () => {
    const { user } = open();
    const t = await card("Studio R2");
    await user.click(await within(t).findByRole("button", { name: "Change plan" }));
    const dialog = await screen.findByRole("dialog", { name: "Plan for Studio R2" });
    await user.clear(within(dialog).getByLabelText("Daily"));
    await user.clear(within(dialog).getByLabelText("Weekly"));
    expect(within(dialog).getByText("Keep at least one restore point.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Save plan" })).toBeDisabled();
  });
});

describe("who sees Backups", () => {
  it("tells a member it is for organization admins and calls nothing", async () => {
    const { fake } = open({}, { id: "usr_priya", role: "member" });
    expect(await screen.findByText("Backups are for organization admins")).toBeInTheDocument();
    expect(fake.calls).toEqual([]);
  });
});
