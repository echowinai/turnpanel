import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Outlet } from "react-router";
import { describe, expect, it } from "vitest";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { KeysPage } from "./Keys";
import { PeoplePage } from "./People";

const person = (id: string, name: string, role: string) => ({
  id,
  name,
  email: `${name.split(" ")[0]?.toLowerCase()}@example.org`,
  role,
  shortId: id,
  createdAt: "2026-10-01T09:00:00.000Z",
  removedAt: null,
});

const inShell = (page: React.ReactElement) => [
  { element: <Outlet context={{ spaces: [marketing] }} />, children: [{ path: "/", element: page }] },
];

describe("the people page", () => {
  it("changes a role from the inline select", async () => {
    const calls: unknown[] = [];
    renderPage(<PeoplePage />, {
      routes: inShell(<PeoplePage />),
      tools: {
        "people.list": () => ({
          items: [person("usr_a", "Priya Shah", "member"), person("usr_b", "Sam Rivera", "owner")],
          next: null,
        }),
        "people.setRole": (input) => {
          calls.push(input);
          return person("usr_a", "Priya Shah", "admin");
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("combobox", { name: "Role of Priya Shah" }));
    await user.click(screen.getByRole("option", { name: "Admin" }));
    await waitFor(() => expect(calls).toEqual([{ personId: "usr_a", role: "admin" }]));
  });

  it("opens a fresh invite form after an invitation is sent and the dialog is closed with Done", async () => {
    const calls: unknown[] = [];
    renderPage(<PeoplePage />, {
      routes: inShell(<PeoplePage />),
      tools: {
        "people.list": () => ({ items: [], next: null }),
        "people.invites": () => ({ items: [] }),
        "people.invite": (input) => {
          calls.push(input);
          return { link: null, emailed: true, expiresAt: "2026-11-07T09:00:00.000Z" };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Invite" }));
    await user.type(screen.getByLabelText(/^Email/), "priya@example.org");
    await user.click(screen.getAllByRole("button", { name: "Invite" }).at(-1) as HTMLElement);
    expect(await screen.findByText("An invitation was emailed to priya@example.org.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Done" }));
    await user.click(await screen.findByRole("button", { name: "Invite" }));
    expect(screen.queryByText(/An invitation was emailed/)).toBeNull();
    expect(screen.getByLabelText(/^Email/)).toHaveValue("");
    await user.type(screen.getByLabelText(/^Email/), "sam@example.org");
    await user.click(screen.getAllByRole("button", { name: "Invite" }).at(-1) as HTMLElement);
    expect(await screen.findByText("An invitation was emailed to sam@example.org.")).toBeInTheDocument();
    expect(calls).toHaveLength(2);
  });

  it("asks before removing someone and says what happens", async () => {
    renderPage(<PeoplePage />, {
      routes: inShell(<PeoplePage />),
      tools: { "people.list": () => ({ items: [person("usr_a", "Priya Shah", "member")], next: null }) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Remove Priya Shah" }));
    expect(await screen.findByText(/sessions and API keys end at once/)).toBeInTheDocument();
  });
});

describe("the keys page", () => {
  it("shows a new key once, with a copy action", async () => {
    renderPage(<KeysPage />, {
      routes: inShell(<KeysPage />),
      tools: {
        "keys.list": () => ({ items: [] }),
        "keys.create": () => ({
          key: {
            id: "k1",
            name: "Laptop CLI",
            scope: "read",
            spaceIds: [marketing.id],
            createdAt: "2026-10-01T09:00:00.000Z",
            expiresAt: null,
            lastUsedAt: null,
            start: "tp_key",
          },
          value: "tp_key_abc123",
        }),
      },
    });
    const user = userEvent.setup();
    await user.click((await screen.findAllByRole("button", { name: "Create key" }))[0] as HTMLElement);
    await user.type(screen.getByLabelText(/^Name/), "Laptop CLI");
    await user.click(screen.getByRole("checkbox", { name: "Marketing" }));
    const buttons = screen.getAllByRole("button", { name: "Create key" });
    await user.click(buttons[buttons.length - 1] as HTMLElement);
    expect(await screen.findByDisplayValue("tp_key_abc123")).toBeInTheDocument();
    expect(screen.getByText(/only time the key is shown/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
  });
});
