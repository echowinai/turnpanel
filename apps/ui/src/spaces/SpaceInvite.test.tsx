import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Space } from "@turnpanel/api";
import { ApiError } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { marketing, superSpace } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { emailsIn, SpaceInviteButton, useCanInviteToSpace } from "./SpaceInvite";

const SERVER = { turnpanel: false, personal: false };
const _PERSONAL = { turnpanel: false, personal: true };

function Gate({ space }: { space: Space }) {
  return useCanInviteToSpace(space) ? <SpaceInviteButton space={space} /> : <p>No invite</p>;
}

const methodsAre = (methods: object) => (path: string) => {
  if (path === "/api/sign-in/methods") return methods;
  throw new ApiError("unavailable", "no list");
};

const ORG = [
  {
    id: "usr_priya",
    name: "Priya Shah",
    email: "priya@example.test",
    role: "member",
    shortId: "priya",
    createdAt: "2026-10-01T09:00:00.000Z",
    removedAt: null,
  },
  {
    id: "usr_lee",
    name: "Lee Okafor",
    email: "lee@example.test",
    role: "member",
    shortId: "lee",
    createdAt: "2026-10-01T09:00:00.000Z",
    removedAt: null,
  },
];

describe("who sees Invite", () => {
  it("nobody in the Computer space, which has no members", async () => {
    renderPage(<Gate space={superSpace} />, { getJson: methodsAre(SERVER) });
    await waitFor(() => expect(screen.getByText("No invite")).toBeInTheDocument());
  });

  it("not a member who can't invite to the organization", async () => {
    renderPage(<Gate space={{ ...marketing, role: "member" }} />, {
      getJson: methodsAre(SERVER),
      me: { id: "usr_01j0000000000000000000sam", role: "member" },
    });
    await waitFor(() => expect(screen.getByText("No invite")).toBeInTheDocument());
  });
});

describe("the invite dialog", () => {
  function open(tools: Record<string, (input: unknown, ctx: { space?: string }) => unknown>) {
    return renderPage(<SpaceInviteButton space={marketing} />, {
      getJson: methodsAre(SERVER),
      tools: {
        "people.list": () => ({ items: ORG }),
        "space.members.list": () => ({
          items: [
            { personId: "usr_01j0000000000000000000sam", role: "admin", addedAt: "2026-10-01T09:00:00.000Z" },
          ],
        }),
        ...tools,
      },
    });
  }

  it("adds someone already in the organization, invites a new address, and offers the link when not emailed", async () => {
    const user = userEvent.setup();
    const calls: { name: string; input: unknown; space?: string }[] = [];
    open({
      "space.members.set": (input, ctx) => {
        calls.push({ name: "space.members.set", input, space: ctx.space });
        return { ok: true };
      },
      "people.invite": (input) => {
        calls.push({ name: "people.invite", input });
        return {
          inviteId: "inv_1",
          link: "https://studio.example.test/invite?token=abc",
          emailed: false,
          expiresAt: "2026-11-20T09:00:00.000Z",
        };
      },
    });
    await user.click(await screen.findByRole("button", { name: "Invite people to Marketing" }));
    const who = await screen.findByRole("combobox", { name: "Email addresses or names" });
    // Pick Priya from the organization by typing her name.
    await user.type(who, "pri");
    await user.click(await screen.findByRole("option", { name: /Priya Shah/ }));
    // Lee's address is Lee, so Lee is added rather than invited; the new address is invited.
    await user.type(who, "lee@example.test, ada@example.test,");
    expect(screen.getAllByText(/Priya Shah|Lee Okafor|ada@example.test/).length).toBeGreaterThanOrEqual(3);
    await user.click(screen.getByRole("button", { name: "Invite" }));

    await waitFor(() => expect(screen.getByRole("status", { name: "Invitations" })).toBeInTheDocument());
    expect(calls).toEqual([
      { name: "space.members.set", input: { personId: "usr_priya", role: "member" }, space: "spc_marketing" },
      { name: "space.members.set", input: { personId: "usr_lee", role: "member" }, space: "spc_marketing" },
      {
        name: "people.invite",
        input: {
          email: "ada@example.test",
          role: "member",
          spaces: [{ spaceId: "spc_marketing", role: "member" }],
        },
      },
    ]);
    const lines = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(lines.slice(0, 2)).toEqual(["Priya Shah is now in Marketing.", "Lee Okafor is now in Marketing."]);
    expect(lines[2]).toMatch(/^ada@example.test couldn't be emailed/);
    expect(screen.getByRole("textbox", { name: "Invitation link for ada@example.test" })).toHaveValue(
      "https://studio.example.test/invite?token=abc",
    );
  });

  it("keeps a failed address in the list with why, for another try", async () => {
    const user = userEvent.setup();
    open({
      "people.invite": () => new ApiError("conflict", "ada@example.test already has a pending invitation."),
    });
    await user.click(await screen.findByRole("button", { name: "Invite people to Marketing" }));
    await user.type(screen.getByLabelText("Email addresses or names"), "ada@example.test");
    await user.click(screen.getByRole("button", { name: "Invite" }));
    expect(await screen.findByText(/already has a pending invitation/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove ada@example.test" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Invite" })).toBeEnabled();
  });
});

describe("emailsIn", () => {
  it("finds the addresses in pasted text and keeps the rest", () => {
    expect(emailsIn("ada@example.test; lee@example.test\nPri")).toEqual({
      emails: ["ada@example.test", "lee@example.test"],
      rest: "Pri",
    });
  });
});
