import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatDate } from "../design/format";
import { renderPage } from "../testing/harness";
import { createFakeBackups, FAKE_RECOVERY_KEY, fakeSnapshots } from "./fake";
import { RestoredNotice, useRestoredNotice } from "./RestoredNotice";
import { SetupRestorePage } from "./SetupRestore";

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

function open(o: { needsOwner?: boolean } = {}) {
  const fake = createFakeBackups({ ticks: 2 });
  renderPage(<SetupRestorePage />, {
    postJson: fake.postJson,
    getJson: (path) => (path === "/api/v1/setup" ? { needsOwner: o.needsOwner ?? true } : fake.getJson(path)),
  });
  return { fake, user: userEvent.setup() };
}

const newest = fakeSnapshots()[0];

describe("Restore from a backup, in setup", () => {
  it("takes the place, the recovery key and a restore point, then restores with progress", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const { fake, user } = open();
    expect(await screen.findByRole("heading", { name: "Restore from a backup" })).toBeInTheDocument();
    await user.type(screen.getByLabelText(/^Endpoint/), "https://s3.example.com");
    await user.type(screen.getByLabelText(/^Bucket/), "northwind-backups");
    await user.type(screen.getByLabelText(/^Access key ID/), "AKEXAMPLE0001");
    await user.type(screen.getByLabelText(/^Secret access key/), "example-secret");
    await user.click(screen.getByRole("button", { name: "Continue" }));

    expect(await screen.findByRole("heading", { name: "Your recovery key" })).toBeInTheDocument();
    await user.type(screen.getByLabelText(/^Recovery key/), "maple orbit candle");
    await user.click(screen.getByRole("button", { name: "Open the backups" }));
    expect(await screen.findByText(/doesn't open this repository/)).toBeInTheDocument();
    const key = screen.getByLabelText(/^Recovery key/);
    await user.clear(key);
    await user.type(key, FAKE_RECOVERY_KEY);
    await user.click(screen.getByRole("button", { name: "Open the backups" }));

    expect(await screen.findByRole("heading", { name: "Choose a restore point" })).toBeInTheDocument();
    expect(screen.getByText("Northwind Studio")).toBeInTheDocument();
    const points = screen.getByRole("radiogroup", { name: "Restore point" });
    expect(within(points).getAllByRole("radio")).toHaveLength(3);
    expect(within(points).getAllByRole("radio")[0]).toBeChecked();
    expect(within(points).getAllByText(/4\.20 GB · Marketing and Field notes · Verified/)).toHaveLength(2);
    expect(within(points).getByText(/4\.20 GB · Marketing · Partial/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Restore this organization" }));

    expect(fake.calls.filter((c) => c.name === "setup.open").at(-1)?.input).toMatchObject({
      endpoint: "https://s3.example.com",
      bucket: "northwind-backups",
      accessKeyId: "AKEXAMPLE0001",
      secretAccessKey: "example-secret",
      recoveryKey: FAKE_RECOVERY_KEY,
    });
    expect(fake.calls.find((c) => c.name === "setup.start")?.input).toEqual({
      openId: "opn_1",
      organizationId: "org_northwind",
      snapshotId: newest?.id,
    });
    expect(await screen.findByRole("region", { name: "Restore progress" })).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { name: "Your organization is back" }, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        `Restored from the backup of ${formatDate(newest?.at as string)}. Start jobs and automations when you're ready.`,
      ),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open TurnPanel" }));
    expect(assign).toHaveBeenCalledWith("/");
  }, 10_000);

  it("takes the repository password instead of a recovery key", async () => {
    const { fake, user } = open();
    await user.type(await screen.findByLabelText(/^Endpoint/), "https://s3.example.com");
    await user.type(screen.getByLabelText(/^Bucket/), "northwind-backups");
    await user.type(screen.getByLabelText(/^Access key ID/), "AKEXAMPLE0001");
    await user.type(screen.getByLabelText(/^Secret access key/), "example-secret");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(await screen.findByRole("radio", { name: "Password" }));
    await user.type(screen.getByLabelText("Repository password"), "an example password");
    await user.click(screen.getByRole("button", { name: "Open the backups" }));
    expect(await screen.findByRole("heading", { name: "Choose a restore point" })).toBeInTheDocument();
    const sent = fake.calls.find((c) => c.name === "setup.open")?.input as Record<string, unknown>;
    expect(sent.password).toBe("an example password");
    expect(sent).not.toHaveProperty("recoveryKey");
  });

  it("refuses on a machine that is set up already, and says where restores are", async () => {
    open({ needsOwner: false });
    expect(
      await screen.findByRole("heading", { name: "This TurnPanel is set up already" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/open Settings, Backups/)).toBeInTheDocument();
  });
});

function Probe() {
  const notice = useRestoredNotice();
  return notice.at ? <RestoredNotice at={notice.at} onDismiss={notice.dismiss} /> : <p>No notice</p>;
}

describe("the restored banner", () => {
  const done = {
    state: "done",
    phase: null,
    filesDone: 0,
    bytesDone: 0,
    bytesTotal: null,
    error: null,
    restoredFrom: "2026-11-12T11:30:00.000Z",
    organizationName: "Northwind Studio",
  };

  it("says what the organization was restored from until it is dismissed", async () => {
    renderPage(<Probe />, { getJson: (path) => (path === "/api/v1/setup/restore" ? done : null) });
    const banner = await screen.findByRole("region", { name: "Restored from a backup" });
    expect(banner).toHaveTextContent(
      `Restored from the backup of ${formatDate(done.restoredFrom)}. Start jobs and automations when you're ready.`,
    );
    await userEvent.setup().click(within(banner).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.getByText("No notice")).toBeInTheDocument());
    expect(window.localStorage.getItem("turnpanel.restoredNotice.dismissed")).toBe(done.restoredFrom);
  });

  it("lets an organization admin start every paused space's jobs and automations, then goes", async () => {
    const fake = createFakeBackups();
    renderPage(<Probe />, {
      tools: fake.tools,
      getJson: (path) => (path === "/api/v1/setup/restore" ? done : null),
    });
    const banner = await screen.findByRole("region", { name: "Restored from a backup" });
    await userEvent
      .setup()
      .click(await within(banner).findByRole("button", { name: "Start jobs and automations" }));
    await waitFor(() => expect(screen.getByText("No notice")).toBeInTheDocument());
    expect(fake.calls.filter((c) => c.name === "backups.restore.resume").map((c) => c.input)).toEqual([{}]);
    expect(window.localStorage.getItem("turnpanel.restoredNotice.dismissed")).toBe(done.restoredFrom);
  });

  it("offers a member only Dismiss", async () => {
    const view = renderPage(<Probe />, {
      me: { id: "per_member", role: "member" },
      getJson: (path) => (path === "/api/v1/setup/restore" ? done : null),
    });
    const banner = await screen.findByRole("region", { name: "Restored from a backup" });
    // Once the session says who this is, there is still no action for a member.
    await waitFor(() => expect(view.queryClient.getQueryData(["session"])).toBeTruthy());
    expect(within(banner).getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
    expect(
      within(banner).queryByRole("button", { name: "Start jobs and automations" }),
    ).not.toBeInTheDocument();
  });

  it("shows nothing on a machine that wasn't restored", async () => {
    renderPage(<Probe />, { getJson: () => ({ ...done, state: "idle", restoredFrom: null }) });
    expect(await screen.findByText("No notice")).toBeInTheDocument();
  });
});
