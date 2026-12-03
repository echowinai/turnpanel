import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { GeneralSettings } from "./General";
import { PeopleSettings } from "./People";

const space = { ...marketing, role: "admin" as const };

describe("general settings", () => {
  it("keeps Save off until something changes, then saves only what changed", async () => {
    const calls: unknown[] = [];
    renderPage(<GeneralSettings />, {
      space,
      tools: {
        "space.settings.get": () => ({ description: "Launch work" }),
        "spaces.update": (input) => {
          calls.push(input);
          return { ...space, name: "Growth" };
        },
      },
    });
    const user = userEvent.setup();
    const save = await screen.findByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    const name = screen.getByLabelText("Name");
    await user.clear(name);
    expect(screen.getByText("Give the space a name.")).toBeInTheDocument();
    expect(save).toBeDisabled();
    await user.type(name, "Growth");
    expect(screen.getByText("Unsaved changes.")).toBeInTheDocument();
    await user.click(save);
    await waitFor(() => expect(calls).toEqual([{ name: "Growth", icon: space.icon }]));
  });
});

describe("general settings, migration", () => {
  it("says where the space was migrated from and when, with the report behind it", async () => {
    const at = "2026-11-01T10:00:00.000Z";
    renderPage(<GeneralSettings />, {
      space,
      tools: {
        "space.settings.get": () => ({
          description: null,
          migratedFrom: {
            spaceId: "spc_alpha",
            name: "Alpha",
            at,
            by: "usr_a",
            migrationId: "mig_1",
            report: {
              comesAlong: [{ id: "work", label: "Shared work", detail: "4.1 GB copied", applies: true }],
              staysBehind: [{ id: "jobs", label: "Jobs", detail: "312 jobs stayed in Alpha", applies: true }],
              warnings: [{ kind: "link", text: "2 links pointed into Alpha's folders." }],
            },
          },
        }),
      },
    });
    const day = new Date(at).toLocaleDateString(undefined, {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
    expect(await screen.findByText(`Migrated from Alpha on ${day}`)).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Show the report" }));
    const dialog = await screen.findByRole("dialog", { name: "Migrated from Alpha" });
    expect(within(dialog).getByText("4.1 GB copied")).toBeInTheDocument();
    expect(within(dialog).getByText("312 jobs stayed in Alpha")).toBeInTheDocument();
    expect(within(dialog).getByText("2 links pointed into Alpha's folders.")).toBeInTheDocument();
  });

  it("says where the old space was migrated to", async () => {
    renderPage(<GeneralSettings />, {
      space,
      tools: {
        "space.settings.get": () => ({
          description: null,
          migratedTo: {
            spaceId: "spc_beta",
            name: "Beta",
            at: "2026-11-01T10:00:00.000Z",
            migrationId: "mig_1",
          },
        }),
      },
    });
    expect(await screen.findByText("Migrated to Beta")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Beta" })).toHaveAttribute("href", "/spaces/spc_beta/jobs");
  });
});

describe("people settings", () => {
  it("confirms before removing a member, and says what they lose", async () => {
    const calls: unknown[] = [];
    renderPage(<PeopleSettings />, {
      space,
      tools: {
        "space.members.list": () => ({ items: [{ personId: "usr_a", role: "member" }] }),
        "people.list": () => ({
          items: [{ id: "usr_a", name: "Priya Shah", email: "priya@example.test", removedAt: null }],
        }),
        "space.members.set": (input) => {
          calls.push(input);
          return {};
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Remove Priya Shah" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/lose access/)).toBeInTheDocument();
    expect(calls).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(calls).toEqual([{ personId: "usr_a", role: null }]));
  });

  it("changes a role from the inline select", async () => {
    const calls: unknown[] = [];
    renderPage(<PeopleSettings />, {
      space,
      tools: {
        "space.members.list": () => ({ items: [{ personId: "usr_a", role: "member" }] }),
        "people.list": () => ({
          items: [{ id: "usr_a", name: "Priya Shah", email: "priya@example.test", removedAt: null }],
        }),
        "space.members.set": (input) => {
          calls.push(input);
          return {};
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("combobox", { name: "Role of Priya Shah" }));
    await user.click(await screen.findByRole("option", { name: /Admin/ }));
    await waitFor(() => expect(calls).toEqual([{ personId: "usr_a", role: "admin" }]));
  });
});
