import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { TurnpanelAccountCard } from "./TurnpanelAccountCard";

const linked = {
  linked: true,
  email: "sam@example.org",
  name: "Sam Rivera",
  linkedAt: "2026-10-28T09:00:00Z",
};
const notLinked = { linked: false, email: null, name: null, linkedAt: null };

const show = (
  link: unknown,
  o: { self?: boolean; offered?: boolean; path?: string; unlink?: (i: unknown) => unknown } = {},
) =>
  renderPage(<TurnpanelAccountCard personId="usr_p" self={o.self ?? true} />, {
    route: "/people/:personId",
    path: o.path ?? "/people/usr_p",
    getJson: (p) => {
      if (p === "/api/sign-in/methods") return { turnpanel: o.offered ?? true };
      throw new Error("unexpected call");
    },
    tools: {
      "people.turnpanelLink": () => link,
      "people.turnpanelUnlink": o.unlink ?? (() => ({ ok: true })),
    },
  });

describe("the TurnPanel account card", () => {
  it("shows who you are linked to and lets you unlink", async () => {
    const calls: unknown[] = [];
    const { callTool } = show(linked, {
      unlink: (i) => {
        calls.push(i);
        return { ok: true };
      },
    });
    expect(await screen.findByText("Linked to sam@example.org")).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Unlink TurnPanel account" }));
    await user.click(await screen.findByRole("button", { name: "Unlink" }));
    await waitFor(() => expect(calls).toEqual([{}]));
    expect(callTool).toHaveBeenCalledWith("people.turnpanelUnlink", {}, expect.anything());
  });

  it("offers Link, which leaves for TurnPanel and comes back to the profile", async () => {
    show(notLinked);
    expect(await screen.findByText("Not linked")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Link TurnPanel account" })).toHaveAttribute(
      "href",
      "/api/sign-in/turnpanel/start?purpose=link&next=%2Fpeople%2Fusr_p",
    );
  });

  it("says nothing about linking when the organization doesn't offer it", async () => {
    show(notLinked, { offered: false });
    await waitFor(() => expect(screen.queryByText("TurnPanel account")).toBeNull());
  });

  it("says why a link was refused", async () => {
    show(notLinked, { path: "/people/usr_p?turnpanel_error=already_linked" });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "That TurnPanel account is already linked to someone else in this organization.",
    );
  });

  it("lets an admin remove someone else's link, and shows nothing when there is none", async () => {
    const calls: unknown[] = [];
    show(linked, {
      self: false,
      unlink: (i) => {
        calls.push(i);
        return { ok: true };
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Remove TurnPanel account link" }));
    await user.click(await screen.findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(calls).toEqual([{ personId: "usr_p" }]));
  });

  it("shows nothing on someone else's profile when they have no link", async () => {
    show(notLinked, { self: false });
    await waitFor(() => expect(screen.queryByText("TurnPanel account")).toBeNull());
  });
});
