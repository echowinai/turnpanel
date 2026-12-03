import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { Outlet } from "react-router";
import { describe, expect, it } from "vitest";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { PeoplePage } from "../workspace/People";
import { PersonProfilePage } from "./PersonProfilePage";

const person = (id: string, name: string, role: string, extra: object = {}) => ({
  id,
  name,
  email: `${name.split(" ")[0]?.toLowerCase()}@example.org`,
  role,
  shortId: id,
  createdAt: "2026-10-01T09:00:00.000Z",
  removedAt: null,
  ...extra,
});

const invite = (id: string, email: string, extra: object = {}) => ({
  id,
  email,
  role: "member",
  spaceCount: 1,
  invitedBy: "Sam Rivera",
  createdAt: "2026-10-20T09:00:00.000Z",
  expiresAt: "2030-10-27T09:00:00.000Z",
  expired: false,
  ...extra,
});

const inShell = (page: React.ReactElement) => [
  { element: <Outlet context={{ spaces: [marketing] }} />, children: [{ path: "/", element: page }] },
];

const basePeople = {
  "people.list": () => ({
    items: [
      person("usr_s", "Sam Rivera", "owner"),
      person("usr_p", "Priya Shah", "member"),
      person("usr_l", "Lee Okafor", "admin"),
      person("usr_x", "Max Gone", "member", { removedAt: "2026-10-10T09:00:00.000Z" }),
    ],
    next: null,
  }),
  "people.invites": () => ({ items: [invite("inv_1", "ana@example.org")] }),
};

describe("the people list", () => {
  it("lists pending invitations and resends one with a fresh link", async () => {
    const calls: unknown[] = [];
    renderPage(<PeoplePage />, {
      routes: inShell(<PeoplePage />),
      tools: {
        ...basePeople,
        "people.resendInvite": (input) => {
          calls.push(input);
          return {
            inviteId: "inv_1",
            link: "https://panel.example.org/invite/abc",
            emailed: false,
            expiresAt: "2030-11-01T09:00:00.000Z",
          };
        },
      },
    });
    const user = userEvent.setup();
    const pending = await screen.findByRole("list", { name: "Pending invitations" });
    expect(within(pending).getByText("ana@example.org")).toBeInTheDocument();
    await user.click(within(pending).getByRole("button", { name: "Resend invitation to ana@example.org" }));
    await waitFor(() => expect(calls).toEqual([{ inviteId: "inv_1" }]));
    expect(await screen.findByDisplayValue("https://panel.example.org/invite/abc")).toBeInTheDocument();
  });

  it("asks before revoking an invitation, then revokes it", async () => {
    const calls: unknown[] = [];
    renderPage(<PeoplePage />, {
      routes: inShell(<PeoplePage />),
      tools: {
        ...basePeople,
        "people.revokeInvite": (input) => {
          calls.push(input);
          return { ok: true };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Revoke invitation to ana@example.org" }));
    expect(await screen.findByText(/link stops working at once/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(calls).toEqual([{ inviteId: "inv_1" }]));
  });

  it("searches by name or email and marks the match", async () => {
    renderPage(<PeoplePage />, { routes: inShell(<PeoplePage />), tools: basePeople });
    const user = userEvent.setup();
    await user.type(await screen.findByRole("searchbox", { name: "Search people" }), "priy");
    const list = await screen.findByRole("list", { name: "People" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(within(list).getByText("priy", { selector: "mark" })).toBeInTheDocument();
    expect(screen.queryByText("Lee Okafor")).not.toBeInTheDocument();
  });

  it("filters by role and keeps removed people out unless asked", async () => {
    renderPage(<PeoplePage />, { routes: inShell(<PeoplePage />), tools: basePeople });
    const user = userEvent.setup();
    const list = await screen.findByRole("list", { name: "People" });
    expect(within(list).queryByText("Max Gone")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Admins/ }));
    expect(within(screen.getByRole("list", { name: "People" })).getAllByRole("listitem")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: /^Removed/ }));
    expect(await screen.findByText("Max Gone")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Invited/ }));
    expect(screen.getByText("ana@example.org")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "People" })).not.toBeInTheDocument();
  });

  it("links each person to their profile", async () => {
    renderPage(<PeoplePage />, { routes: inShell(<PeoplePage />), tools: basePeople });
    expect(await screen.findByRole("link", { name: "Priya Shah" })).toHaveAttribute("href", "/people/usr_p");
  });
});

const profile = (extra: object = {}) => ({
  ...person("usr_p", "Priya Shah", "member"),
  image: null,
  lastSignInAt: "2026-10-24T09:00:00.000Z",
  spaces: [{ id: marketing.id, name: "Marketing", icon: "📣", role: "member" }],
  recentJobs: [
    {
      id: "job_1",
      title: "Draft the launch post",
      spaceId: marketing.id,
      spaceName: "Marketing",
      updatedAt: "2026-10-24T09:00:00.000Z",
    },
  ],
  ...extra,
});

describe("a person's profile", () => {
  const route = (
    tools: Record<string, (i: unknown) => unknown>,
    me?: { id: string; role: "owner" | "admin" | "member" },
  ) =>
    renderPage(<PersonProfilePage />, {
      route: "/people/:personId",
      path: "/people/usr_p",
      tools,
      ...(me ? { me } : {}),
    });

  it("shows the person, the spaces you share and their recent jobs", async () => {
    route({ "people.get": () => profile() });
    expect(await screen.findByRole("heading", { name: "Priya Shah" })).toBeInTheDocument();
    expect(screen.getByText(/priya@example.org/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Marketing\s*Member/ })).toHaveAttribute(
      "href",
      `/spaces/${marketing.id}`,
    );
    expect(screen.getByRole("link", { name: /Draft the launch post/ })).toHaveAttribute(
      "href",
      `/spaces/${marketing.id}/jobs/job_1`,
    );
  });

  it("says so when there is no such person", async () => {
    route({ "people.get": () => new ApiError("not_found", "No such person.") });
    expect(await screen.findByText(/isn't in this organization, or you can't see them/)).toBeInTheDocument();
  });

  it("offers an admin the role and remove controls", async () => {
    const roles: unknown[] = [];
    route({
      "people.get": () => profile(),
      "people.setRole": (input) => {
        roles.push(input);
        return person("usr_p", "Priya Shah", "admin");
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("combobox", { name: "Role of Priya Shah" }));
    await user.click(screen.getByRole("option", { name: "Admin" }));
    await waitFor(() => expect(roles).toEqual([{ personId: "usr_p", role: "admin" }]));
    expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument();
  });

  it("lets you edit your own profile but not manage yourself", async () => {
    const updates: unknown[] = [];
    route(
      {
        "people.get": () => profile(),
        "people.updateProfile": (input) => {
          updates.push(input);
          return person("usr_p", "Priya S. Shah", "member");
        },
      },
      { id: "usr_p", role: "member" },
    );
    const user = userEvent.setup();
    const name = await screen.findByLabelText("Your name");
    await user.clear(name);
    await user.type(name, "Priya S. Shah");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updates).toEqual([{ name: "Priya S. Shah" }]));
    expect(await screen.findByText("Name saved.")).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: /Role of/ })).not.toBeInTheDocument();
  });
  const account = (over: object = {}) => ({
    harness: "claude-code",
    label: "Claude Code",
    loginFlow: "copy_code",
    accountScope: "person",
    state: "signed_in",
    accountLabel: "priya@example.org",
    method: "sign_in",
    checkedAt: null,
    signedInAt: null,
    signInSpace: { id: marketing.id, name: "Marketing" },
    ...over,
  });

  it("lists your harness accounts in words and signs one out", async () => {
    const logouts: unknown[] = [];
    route(
      {
        "people.get": () => profile(),
        "harnesses.accounts": () => ({
          items: [
            account(),
            account({
              harness: "codex",
              label: "Codex",
              state: "signed_out",
              accountLabel: null,
              method: null,
            }),
            account({ harness: "opencode", label: "OpenCode", method: "api_key", accountLabel: null }),
            account({
              harness: "cursor",
              label: "Cursor",
              accountScope: "space",
              state: "signed_out",
              accountLabel: null,
              method: null,
            }),
          ],
        }),
        "harnesses.logout": (input) => {
          logouts.push(input);
          return { signedOut: true };
        },
      },
      { id: "usr_p", role: "member" },
    );
    const user = userEvent.setup();
    expect(await screen.findByRole("heading", { name: "Harness accounts" })).toBeInTheDocument();
    expect(await screen.findByText("Signed in as priya@example.org")).toBeInTheDocument();
    expect(screen.getByText("Not signed in")).toBeInTheDocument();
    expect(screen.getByText("Signed in with an API key")).toBeInTheDocument();
    expect(screen.getByText("Signed in per space, from each space's Tools page")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in to Codex" })).toBeInTheDocument();
    // Signed in, the rest is in its menu.
    await user.click(screen.getByRole("button", { name: "More for Claude Code" }));
    await user.click(await screen.findByRole("menuitem", { name: /Sign out/ }));
    await waitFor(() => expect(logouts).toEqual([{ harness: "claude-code" }]));
  });

  it("lets an admin remove someone else's sign-in, without their account name", async () => {
    const logouts: unknown[] = [];
    route({
      "people.get": () => profile(),
      "harnesses.accounts": () => ({ items: [account({ accountLabel: null })] }),
      "harnesses.logout": (input) => {
        logouts.push(input);
        return { signedOut: true };
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Remove Claude Code sign-in" }));
    await waitFor(() => expect(logouts).toEqual([{ harness: "claude-code", personId: "usr_p" }]));
    expect(screen.queryByRole("button", { name: /^Sign in/ })).not.toBeInTheDocument();
  });
});
