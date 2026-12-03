import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { routes } from "../routes";
import { renderPage } from "../testing/harness";
import { AcceptInvite } from "./AcceptInvite";

const PREVIEW = { organization: "Northwind Studio", email: "lee@example.org", invitedBy: "Sam Rivera" };
const preview = (path: string) => (path.startsWith("/api/v1/invitations/preview") ? PREVIEW : null);

describe("the invitation page", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("names the organization and who invited them, then sends the token with a name and password", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const { postJson, getJson } = renderPage(<AcceptInvite />, {
      route: "/invite/:token",
      path: "/invite/inv_abc",
      getJson: preview,
    });
    expect(await screen.findByRole("heading", { name: "Join Northwind Studio" })).toBeInTheDocument();
    expect(screen.getByText(/Sam Rivera invited you as lee@example.org/)).toBeInTheDocument();
    expect(getJson).toHaveBeenCalledWith("/api/v1/invitations/preview?token=inv_abc", expect.anything());
    await userEvent.type(screen.getByLabelText("Your name"), "Lee Park");
    await userEvent.type(screen.getByLabelText(/^Password/), "marigold-harbour-77-lamp");
    await userEvent.click(screen.getByRole("button", { name: "Join" }));
    expect(postJson).toHaveBeenCalledWith("/api/v1/invitations/accept", {
      token: "inv_abc",
      name: "Lee Park",
      password: "marigold-harbour-77-lamp",
    });
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
  });

  it("names the spaces it adds, and goes straight into the first one after joining", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    renderPage(<AcceptInvite />, {
      route: "/invite/:token",
      path: "/invite/inv_abc",
      getJson: (p) =>
        p.startsWith("/api/v1/invitations/preview") ? { ...PREVIEW, spaces: ["Design", "Ops"] } : null,
      postJson: () => ({ personId: "usr_lee", next: "/spaces/spc_design" }),
    });
    expect(
      await screen.findByText(/Sam Rivera invited you to Design and Ops as lee@example.org/),
    ).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Your name"), "Lee Park");
    await userEvent.type(screen.getByLabelText(/^Password/), "marigold-harbour-77-lamp");
    await userEvent.click(screen.getByRole("button", { name: "Join" }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/spaces/spc_design"));
  });

  it("asks for the emailed code to confirm the email before signing the new member in", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const step = {
      challenge: "chl-join",
      email: "lee@example.org",
      purpose: "verify_email",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      resendAt: new Date(Date.now() + 30_000).toISOString(),
      attemptsLeft: 5,
    };
    const { postJson } = renderPage(<AcceptInvite />, {
      route: "/invite/:token",
      path: "/invite/inv_abc",
      getJson: preview,
      postJson: (path) =>
        path === "/api/v1/invitations/accept"
          ? { personId: "usr_lee", next: "/spaces/spc_design", secondFactor: step }
          : { ok: true },
    });
    await userEvent.type(await screen.findByLabelText("Your name"), "Lee Park");
    await userEvent.type(screen.getByLabelText(/^Password/), "marigold-harbour-77-lamp");
    await userEvent.click(screen.getByRole("button", { name: "Join" }));
    expect(await screen.findByRole("heading", { name: "Confirm your email" })).toBeInTheDocument();
    expect(assign).not.toHaveBeenCalled();
    await userEvent.click(screen.getAllByRole("textbox", { name: /Digit/ })[0] as HTMLElement);
    await userEvent.paste("123456");
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/spaces/spc_design"));
    expect(postJson).toHaveBeenCalledWith("/api/sign-in/code", { challenge: "chl-join", code: "123456" });
  });

  it("shows the organization's logo above the title, and nothing extra without one", async () => {
    renderPage(<AcceptInvite />, {
      route: "/invite/:token",
      path: "/invite/inv_abc",
      getJson: () => ({ ...PREVIEW, logoUrl: "/api/sign-in/logo?v=4" }),
    });
    await screen.findByRole("heading", { name: "Join Northwind Studio" });
    expect(document.querySelector("img[data-organization-logo]")).toHaveAttribute(
      "src",
      "/api/sign-in/logo?v=4",
    );
    cleanup();
    renderPage(<AcceptInvite />, {
      route: "/invite/:token",
      path: "/invite/inv_abc",
      getJson: () => ({ ...PREVIEW, logoUrl: null }),
    });
    await screen.findByRole("heading", { name: "Join Northwind Studio" });
    expect(document.querySelector("img[data-organization-logo]")).toBeNull();
  });

  it("says Join TurnPanel while the organization has no name", async () => {
    renderPage(<AcceptInvite />, {
      route: "/invite/:token",
      path: "/invite/inv_abc",
      getJson: () => ({ ...PREVIEW, organization: null }),
    });
    expect(await screen.findByRole("heading", { name: "Join TurnPanel" })).toBeInTheDocument();
  });

  it("is what an invitation link opens in the app, not the sign-in page", async () => {
    renderPage(<p />, { routes, path: "/invite/inv_abc", getJson: preview });
    expect(await screen.findByRole("heading", { name: "Join Northwind Studio" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  });

  it("says up front when the invitation was used, expired or revoked, with no form", async () => {
    renderPage(<AcceptInvite />, {
      route: "/invite/:token",
      path: "/invite/used",
      getJson: () => {
        throw new ApiError(
          "conflict",
          "That invitation has already been used. Sign in, or ask for a new invitation.",
        );
      },
    });
    expect(await screen.findByRole("heading", { name: "This invitation can't be used" })).toBeInTheDocument();
    expect(screen.getByText(/already been used/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Your name")).toBeNull();
    expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
  });

  it("shows the server's reason when accepting fails", async () => {
    renderPage(<AcceptInvite />, {
      route: "/invite/:token",
      path: "/invite/inv_abc",
      getJson: preview,
      postJson: () => {
        throw new Error("That invitation isn't valid any more. Ask for a new one.");
      },
    });
    await userEvent.type(await screen.findByLabelText("Your name"), "Lee Park");
    await userEvent.type(screen.getByLabelText(/^Password/), "marigold-harbour-77-lamp");
    await userEvent.click(screen.getByRole("button", { name: "Join" }));
    expect(await screen.findByText(/isn't valid any more/)).toBeInTheDocument();
  });
});

describe("accepting with TurnPanel", () => {
  const page = (methods: Record<string, unknown>, path = "/invite/inv_abc") =>
    renderPage(<AcceptInvite />, {
      route: "/invite/:token",
      path,
      getJson: (p) => {
        if (p.startsWith("/api/v1/invitations/preview")) return PREVIEW;
        if (p === "/api/sign-in/methods") return methods;
        return null;
      },
    });

  it("is the main way in whenever Sign in with TurnPanel is available, with no form to fill in", async () => {
    page({ turnpanel: true, methods: ["password", "code", "passkey", "turnpanel"], password: true });
    expect(await screen.findByRole("link", { name: /Continue with TurnPanel account/ })).toHaveAttribute(
      "href",
      "/api/sign-in/turnpanel/start?purpose=accept_invite&invite=inv_abc&next=%2F",
    );
    expect(screen.getByText(/You can use Google/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/^Password/)).toBeNull();
    expect(screen.queryByLabelText("Your name")).toBeNull();
    expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
  });

  it("keeps creating a password as a secondary choice", async () => {
    page({ turnpanel: true, methods: ["password", "code", "passkey", "turnpanel"], password: true });
    await userEvent.click(await screen.findByRole("button", { name: "Create a password instead" }));
    expect(screen.getByLabelText("Your name")).toBeInTheDocument();
    expect(screen.getByLabelText(/^Password/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Join" })).toBeInTheDocument();
    // TurnPanel is still there, now beside the form.
    expect(screen.getByRole("link", { name: /Continue with TurnPanel account/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create a password instead" })).toBeNull();
  });

  it("is the only way when the organization signs in only with TurnPanel", async () => {
    page({ turnpanel: true, methods: ["turnpanel"], password: false });
    expect(await screen.findByRole("link", { name: /Continue with TurnPanel account/ })).toBeInTheDocument();
    expect(screen.getByText(/Continue with the TurnPanel account for that email/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Your name")).toBeNull();
    expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create a password instead" })).toBeNull();
  });

  it("explains why another account can't join, naming the invited address hidden, with Switch account", async () => {
    page(
      { turnpanel: true, methods: ["turnpanel"], password: false },
      "/invite/inv_abc?turnpanel_error=email_mismatch",
    );
    expect(
      await screen.findByText(
        "That TurnPanel account has a different email. This invitation is for l•••@example.org, and only that address can accept it, so a forwarded link can't let someone else in. Switch to the account for that email, or ask for an invitation to the one you use.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Switch account" })).toHaveAttribute(
      "href",
      "/api/sign-in/turnpanel/start?purpose=accept_invite&invite=inv_abc&next=%2F&switch=1",
    );
  });

  it("isn't offered when Sign in with TurnPanel isn't available", async () => {
    page({ turnpanel: false });
    await screen.findByRole("heading", { name: "Join Northwind Studio" });
    expect(screen.queryByRole("link", { name: /Continue with TurnPanel account/ })).toBeNull();
    expect(screen.getByLabelText(/^Password/)).toBeInTheDocument();
  });

  it("says a used invitation can't be used when TurnPanel comes back with it", async () => {
    page({ turnpanel: true, methods: ["turnpanel"] }, "/invite/inv_abc?turnpanel_error=invitation_unusable");
    expect(await screen.findByText(/can't be used any more/)).toBeInTheDocument();
  });
});
