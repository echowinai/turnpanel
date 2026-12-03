import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { fieldNotes, makeSpace, marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { AppsPage } from "./AppsPage";

const ID = "app_01j00000000000000000000001";
const leads = {
  id: ID,
  name: "Leads tracker",
  description: "Leads by stage",
  version: "1.0.0",
  status: "installed" as const,
  enabled: true,
  capabilities: ["storage"],
  views: [],
  problem: null,
};
const viewing = makeSpace({ id: "spc_board", name: "Board", icon: "B", role: "viewer" });

function plan(input: { mode: "copy" | "move"; withData: boolean }, extra: Record<string, unknown> = {}) {
  return {
    mode: input.mode,
    appId: ID,
    name: "Leads tracker (copy)",
    sourceName: "Leads tracker",
    nameTaken: true,
    targetAppId: input.mode === "move" ? ID : null,
    toSpace: { id: fieldNotes.id, name: "Field notes" },
    installed: true,
    withData: input.withData,
    includes: input.withData
      ? ["Its code, manifest and icon", "Its data: the database's rows and the app's saved settings"]
      : ["Its code, manifest and icon", "Fresh, empty data"],
    data: { bytes: 2_400_000, rows: 1200, personValues: 2, fileBytes: 30_000 },
    capabilities: [{ capability: "storage", description: "Keep its own data", added: false }],
    manifestHash: "h1",
    needsApproval: false,
    secrets: [{ name: "CRM_TOKEN", reason: "Reads the CRM", presentThere: false }],
    notes:
      input.mode === "move"
        ? [
            "It is removed from this space once it works in Field notes. Links to it here will say it isn't installed.",
          ]
        : [],
    problem: null,
    ...extra,
  };
}

async function openMenuItem(name: string) {
  // The menu offers what the person may do once their session is in.
  await screen.findByRole("button", { name: "Uninstall" });
  fireEvent.contextMenu(await screen.findByRole("region", { name: "Leads tracker" }));
  await userEvent.click(await screen.findByRole("menuitem", { name }));
  return screen.findByRole("dialog");
}

describe("copying and moving an app to another space", () => {
  it("copies without data by default, showing what will happen first and listing only spaces it can go to", async () => {
    const sent: unknown[] = [];
    const planned: unknown[] = [];
    renderPage(<AppsPage />, {
      me: { id: "usr_sam", role: "member" },
      space: { ...marketing, role: "member" },
      tools: {
        "apps.list": () => ({ items: [leads] }),
        "apps.home": () => ({ appId: null }),
        "spaces.list": () => ({ items: [marketing, { ...fieldNotes, role: "member" }, viewing] }),
        "apps.transferPlan": (input) => {
          planned.push(input);
          return plan(input as { mode: "copy"; withData: boolean });
        },
        "apps.copy": (input) => {
          sent.push(input);
          return {
            status: "copied",
            appId: "app_01j00000000000000000000009",
            spaceId: fieldNotes.id,
            name: "Leads tracker (copy)",
            capabilities: [],
            manifestHash: "h1",
            notes: [],
          };
        },
      },
    });
    const user = userEvent.setup();
    const dialog = await openMenuItem("Copy to space…");
    expect(
      within(dialog).getByRole("heading", { name: "Copy Leads tracker to another space" }),
    ).toBeInTheDocument();
    // Only spaces the person can add apps to: not this one, not one they only view.
    expect(await within(dialog).findByRole("radio", { name: "Field notes" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("radio", { name: "Board" })).toBeNull();
    expect(within(dialog).queryByRole("radio", { name: "Marketing" })).toBeNull();
    expect(within(dialog).getByRole("radio", { name: /App only, start empty/ })).toBeChecked();

    await user.click(within(dialog).getByRole("radio", { name: "Field notes" }));
    const summary = await within(dialog).findByRole("region", { name: "What will happen" });
    expect(within(summary).getByText("Leads tracker (copy)")).toBeInTheDocument();
    expect(within(summary).getByText("Fresh, empty data")).toBeInTheDocument();
    expect(within(summary).getByText(/doesn't have CRM_TOKEN/)).toBeInTheDocument();

    await user.click(within(dialog).getByRole("radio", { name: /Bring the app's data/ }));
    expect(await within(dialog).findByText(/About 2.43 MB, 1,?200 rows/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Copy" }));
    expect(await within(dialog).findByText("Copied")).toBeInTheDocument();
    expect(sent).toMatchObject([{ appId: ID, toSpace: fieldNotes.id, withData: true }]);
    expect(within(dialog).getByRole("button", { name: "Open it there" })).toBeInTheDocument();
  });

  it("moves with the data by default and says the app leaves this space", async () => {
    const sent: unknown[] = [];
    renderPage(<AppsPage />, {
      tools: {
        "apps.list": () => ({ items: [leads] }),
        "apps.home": () => ({ appId: null }),
        "spaces.list": () => ({ items: [marketing, { ...fieldNotes, role: "member" }] }),
        "apps.transferPlan": (input) => plan(input as { mode: "move"; withData: boolean }),
        "apps.move": (input) => {
          sent.push(input);
          return {
            status: "moved",
            appId: ID,
            spaceId: fieldNotes.id,
            name: "Leads tracker",
            capabilities: [],
            manifestHash: "h1",
            notes: [],
          };
        },
      },
    });
    const user = userEvent.setup();
    const dialog = await openMenuItem("Move to space…");
    expect(within(dialog).getByRole("radio", { name: /Bring the app's data/ })).toBeChecked();
    await user.click(await within(dialog).findByRole("radio", { name: "Field notes" }));
    expect(await within(dialog).findByText(/removed from this space/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Move" }));
    expect(await within(dialog).findByText("Moved")).toBeInTheDocument();
    expect(sent).toMatchObject([{ appId: ID, toSpace: fieldNotes.id, withData: true }]);
  });

  it("won't go ahead when the server says it can't be done", async () => {
    renderPage(<AppsPage />, {
      tools: {
        "apps.list": () => ({ items: [leads] }),
        "apps.home": () => ({ appId: null }),
        "spaces.list": () => ({ items: [marketing, { ...fieldNotes, role: "member" }] }),
        "apps.transferPlan": (input) =>
          plan(input as { mode: "move"; withData: boolean }, {
            problem: "Field notes runs on another computer in this cluster.",
          }),
      },
    });
    const user = userEvent.setup();
    const dialog = await openMenuItem("Move to space…");
    await user.click(await within(dialog).findByRole("radio", { name: "Field notes" }));
    expect(await within(dialog).findByText(/another computer in this cluster/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Move" })).toBeDisabled();
  });

  it("asks to approve what the app may do and sends the hash it showed", async () => {
    const sent: unknown[] = [];
    renderPage(<AppsPage />, {
      tools: {
        "apps.list": () => ({ items: [leads] }),
        "apps.home": () => ({ appId: null }),
        "spaces.list": () => ({ items: [marketing, { ...fieldNotes, role: "member" }] }),
        "apps.transferPlan": (input) =>
          plan(input as { mode: "copy"; withData: boolean }, {
            needsApproval: true,
            capabilities: [{ capability: "tools:jobs.start", description: "Start jobs", added: true }],
          }),
        "apps.copy": (input) => {
          sent.push(input);
          return {
            status: "copied",
            appId: "app_01j00000000000000000000009",
            spaceId: fieldNotes.id,
            name: "Leads tracker (copy)",
            capabilities: [],
            manifestHash: "h1",
            notes: [],
          };
        },
      },
    });
    const user = userEvent.setup();
    const dialog = await openMenuItem("Copy to space…");
    await user.click(await within(dialog).findByRole("radio", { name: "Field notes" }));
    expect(await within(dialog).findByText("Start jobs")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Approve and copy" }));
    await waitFor(() => expect(sent).toMatchObject([{ approvedHash: "h1" }]));
  });

  it("can cancel while it copies", async () => {
    let finish: (value: unknown) => void = () => {};
    const cancels: unknown[] = [];
    renderPage(<AppsPage />, {
      tools: {
        "apps.list": () => ({ items: [leads] }),
        "apps.home": () => ({ appId: null }),
        "spaces.list": () => ({ items: [marketing, { ...fieldNotes, role: "member" }] }),
        "apps.transferPlan": (input) => plan(input as { mode: "copy"; withData: boolean }),
        "apps.copy": () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
        "apps.transferCancel": (input) => {
          cancels.push(input);
          finish({
            status: "cancelled",
            appId: null,
            spaceId: fieldNotes.id,
            name: "Leads tracker (copy)",
            capabilities: [],
            manifestHash: "h1",
            notes: [],
          });
          return { cancelled: true };
        },
      },
    });
    const user = userEvent.setup();
    const dialog = await openMenuItem("Copy to space…");
    await user.click(await within(dialog).findByRole("radio", { name: "Field notes" }));
    await within(dialog).findByRole("region", { name: "What will happen" });
    await user.click(within(dialog).getByRole("button", { name: "Copy" }));
    expect(await within(dialog).findByRole("meter", { name: "Copied so far" })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(await within(dialog).findByText("Cancelled")).toBeInTheDocument();
    expect(cancels).toMatchObject([{ transferId: expect.stringMatching(/^xfer_/) }]);
  });
});
