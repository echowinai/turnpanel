import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { Navigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderPage } from "../testing/harness";
import { resetPersonalSession } from "./personal";
import { SignIn } from "./SignIn";
import { useSession } from "./session";

const render = (methods: unknown, path = "/sign-in") =>
  renderPage(<SignIn />, {
    route: "/sign-in",
    path,
    getJson: (p) => {
      if (p === "/api/sign-in/methods") return methods;
      throw new Error("unexpected call");
    },
  });

describe("the sign-in page", () => {
  it("shows the organization's logo above its name when it has one", async () => {
    render({
      turnpanel: false,
      organization: "Northwind Studio",
      logoUrl: "/api/sign-in/logo?v=2",
    });
    await screen.findByRole("heading", { name: "Sign in to Northwind Studio" });
    expect(document.querySelector("img[data-organization-logo]")).toHaveAttribute(
      "src",
      "/api/sign-in/logo?v=2",
    );
    cleanup();
    render({ turnpanel: false, organization: "Northwind Studio", logoUrl: null });
    await screen.findByRole("heading", { name: "Sign in to Northwind Studio" });
    expect(document.querySelector("img[data-organization-logo]")).toBeNull();
  });

  it("lands on the page it was sent from once signed in, not back on sign-in", async () => {
    let signedIn = false;
    // Like the shell: a signed-out session sends the person to sign in with where they were going.
    function Jobs() {
      const session = useSession();
      if (session.isPending) return null;
      return session.data ? <p>Jobs</p> : <Navigate to="/sign-in?next=%2Fjobs" replace />;
    }
    renderPage(<SignIn />, {
      route: "/sign-in",
      path: "/jobs",
      routes: [
        { path: "/sign-in", element: <SignIn /> },
        { path: "/jobs", element: <Jobs /> },
      ],
      signedOut: () => !signedIn,
      getJson: (p) => {
        if (p === "/api/v1/setup") return { needsOwner: false };
        if (p === "/api/sign-in/methods") return { turnpanel: false };
        throw new Error("unexpected call");
      },
      postJson: () => {
        signedIn = true;
        return {};
      },
    });
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Email"), "ada@example.org");
    await user.type(screen.getByLabelText("Password"), "a long password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Jobs")).toBeInTheDocument();
  });

  it("sends an organization with no account yet to setup, where the first account is made", async () => {
    renderPage(<SignIn />, {
      route: "/sign-in",
      path: "/sign-in",
      routes: [
        { path: "/sign-in", element: <SignIn /> },
        { path: "/setup", element: <p>Setup</p> },
      ],
      getJson: (p) => {
        if (p === "/api/v1/setup") return { needsOwner: true, variant: "personal" };
        if (p === "/api/sign-in/methods") return { turnpanel: false };
        throw new Error("unexpected call");
      },
    });
    expect(await screen.findByText("Setup")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  });

  it("offers no setup link once the organization exists, only what to do without a password", async () => {
    render({ turnpanel: false });
    await screen.findByRole("button", { name: "Sign in" });
    expect(screen.queryByRole("link", { name: /set it up/i })).toBeNull();
    expect(screen.getByText(/use your invitation link/)).toBeInTheDocument();
  });

  it("greets people with the organization's name", async () => {
    render({ turnpanel: false, organization: "Northwind Studio" });
    expect(await screen.findByRole("heading", { name: "Sign in to Northwind Studio" })).toBeInTheDocument();
  });

  it("says only Sign in while the organization has no name", async () => {
    render({ turnpanel: false, organization: null });
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
  });

  it("offers Sign in with TurnPanel when the organization says so, back to where the person was going", async () => {
    render({ turnpanel: true }, "/sign-in?next=%2Fjobs");
    const link = await screen.findByRole("link", { name: "Sign in with TurnPanel" });
    expect(link).toHaveAttribute("href", "/api/sign-in/turnpanel/start?purpose=signin&next=%2Fjobs");
    expect(screen.getByRole("button", { name: "Sign in" })).toBeInTheDocument();
  });

  it("offers it with no next when the person came here directly", async () => {
    render({ turnpanel: true });
    expect(await screen.findByRole("link", { name: "Sign in with TurnPanel" })).toHaveAttribute(
      "href",
      "/api/sign-in/turnpanel/start?purpose=signin&next=%2F",
    );
  });

  it("doesn't offer it when the organization doesn't", async () => {
    render({ turnpanel: false });
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Sign in with TurnPanel" })).toBeNull();
  });

  it("shows the plain reason when the TurnPanel account isn't linked to anyone", async () => {
    render({ turnpanel: true }, "/sign-in?turnpanel_error=not_linked");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This TurnPanel account isn't linked to anyone in this organization. Sign in another way, then link it from your profile.",
    );
  });

  it("shows nothing for a code it doesn't know", async () => {
    render({ turnpanel: true }, "/sign-in?turnpanel_error=surprise");
    await screen.findByRole("link", { name: "Sign in with TurnPanel" });
    expect(screen.getByRole("alert")).toHaveTextContent("");
  });

  describe("in the desktop app", () => {
    afterEach(() => {
      delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
    });

    it("opens TurnPanel's site in the system browser and waits for it there", async () => {
      const invoke = vi.fn(() => Promise.resolve());
      (window as unknown as { __TAURI__: unknown }).__TAURI__ = {
        core: { invoke },
        event: { listen: vi.fn(() => Promise.resolve(() => {})) },
      };
      const { getJson } = renderPage(<SignIn />, {
        route: "/sign-in",
        path: "/sign-in?next=%2Fjobs",
        getJson: (p) => {
          if (p === "/api/sign-in/methods") return { turnpanel: true };
          if (p.startsWith("/api/sign-in/turnpanel/start"))
            return { url: "https://account.example.org/authorize?request=sir_1" };
          if (p === "/api/sign-in/turnpanel/handoff") return { state: "waiting" };
          throw new Error("unexpected call");
        },
      });
      await userEvent.click(await screen.findByRole("button", { name: "Sign in with TurnPanel" }));
      expect(getJson).toHaveBeenCalledWith(
        "/api/sign-in/turnpanel/start?purpose=signin&next=%2Fjobs&handoff=1",
      );
      expect(invoke).toHaveBeenCalledWith("plugin:opener|open_url", {
        url: "https://account.example.org/authorize?request=sir_1",
      });
      expect(await screen.findByRole("status")).toHaveTextContent("Finish in your browser");
    });
  });

  describe("with a passkey", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("says why when this device has no passkey for this address", async () => {
      vi.stubGlobal("isSecureContext", true);
      vi.stubGlobal("PublicKeyCredential", { parseRequestOptionsFromJSON: (o: unknown) => o });
      vi.stubGlobal("navigator", {
        ...navigator,
        credentials: { get: () => Promise.reject(new DOMException("none", "NotAllowedError")) },
      });
      renderPage(<SignIn />, {
        route: "/sign-in",
        getJson: (p) => {
          if (p === "/api/sign-in/methods") return { turnpanel: false };
          if (p === "/api/auth/passkey/generate-authenticate-options") return { challenge: "c" };
          throw new Error("unexpected call");
        },
      });
      await userEvent.click(await screen.findByRole("button", { name: "Sign in with a passkey" }));
      // A browser reports "closed" and "no passkey here" alike, so the words cover both and name the address.
      expect(await screen.findByRole("alert")).toHaveTextContent(
        /no passkey for localhost: a passkey works only on the address it was made on/,
      );
    });
  });

  describe("in Personal", () => {
    const reload = vi.fn();
    beforeEach(() => {
      resetPersonalSession();
      reload.mockClear();
      window.sessionStorage.clear();
      vi.stubGlobal("location", { ...window.location, reload });
    });
    afterEach(() => vi.unstubAllGlobals());

    const personal = (methods: Record<string, unknown>, postJson?: () => unknown) =>
      renderPage(<SignIn />, {
        route: "/sign-in",
        getJson: (p) => {
          if (p === "/api/sign-in/methods")
            return { personal: true, here: false, password: false, ...methods };
          if (p === "/api/v1/setup") return { needsOwner: false, variant: "personal" };
          throw new Error("unexpected call");
        },
        ...(postJson ? { postJson } : {}),
      });

    it("explains how to get in from another device when no TurnPanel account with a plan is connected", async () => {
      personal({ turnpanel: false });
      expect(
        await screen.findByText(
          "To use TurnPanel from another device, connect a TurnPanel account on the computer TurnPanel runs on, then sign in here with it.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByLabelText("Email")).toBeNull();
      expect(screen.queryByLabelText("Password")).toBeNull();
      expect(screen.queryByRole("button", { name: "Sign in with a passkey" })).toBeNull();
      expect(screen.queryByRole("link", { name: "Sign in with TurnPanel" })).toBeNull();
    });

    it("offers only Sign in with TurnPanel when an account with a plan is connected", async () => {
      personal({ turnpanel: true });
      expect(await screen.findByRole("link", { name: "Sign in with TurnPanel" })).toBeInTheDocument();
      expect(screen.queryByLabelText("Email")).toBeNull();
      expect(screen.queryByText(/connect a TurnPanel account with a Pro plan/)).toBeNull();
    });

    it("asks for the owner's session on this computer, and reloads when it is given", async () => {
      const { postJson } = personal({ here: true }, () => ({ personId: "usr_1" }));
      await waitFor(() => expect(reload).toHaveBeenCalled());
      expect(postJson).toHaveBeenCalledTimes(1);
      expect(postJson).toHaveBeenCalledWith("/api/v1/personal/session", undefined);
    });

    it("shows the server's reason when this computer is refused", async () => {
      personal({ here: true }, () => {
        throw new ApiError("forbidden", "TurnPanel could not open your session on this computer.");
      });
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "TurnPanel could not open your session on this computer.",
      );
      expect(reload).not.toHaveBeenCalled();
    });

    it("does not ask from another device", async () => {
      const { postJson } = personal({ turnpanel: false });
      await screen.findByText(/connect a TurnPanel account/);
      expect(postJson).not.toHaveBeenCalled();
    });
  });
});

describe("the sign-in page with only Sign in with TurnPanel", () => {
  afterEach(() => vi.unstubAllGlobals());
  const only = (
    methods: Record<string, unknown>,
    setup: unknown = { needsOwner: false, web: false },
    path = "/sign-in?next=%2Fjobs",
  ) =>
    renderPage(<SignIn />, {
      route: "/sign-in",
      path,
      getJson: (p) => {
        if (p === "/api/sign-in/methods") return { methods: ["turnpanel"], password: false, ...methods };
        if (p === "/api/v1/setup") return setup;
        throw new Error("unexpected call");
      },
    });

  it("goes straight to TurnPanel, with no button to press", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    only({ turnpanel: true, organization: "Northwind Studio" });
    await vi.waitFor(() =>
      expect(assign).toHaveBeenCalledWith("/api/sign-in/turnpanel/start?purpose=signin&next=%2Fjobs"),
    );
    expect(screen.queryByLabelText("Password")).toBeNull();
  });

  it("stays put with Continue with TurnPanel when TurnPanel sent it back with a problem", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    only({ turnpanel: true }, undefined, "/sign-in?turnpanel_error=not_linked");
    expect(await screen.findByText(/isn't linked to anyone in this organization/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Continue with TurnPanel/ })).toHaveAttribute(
      "href",
      "/api/sign-in/turnpanel/start?purpose=signin&next=%2F",
    );
    expect(assign).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Password")).toBeNull();
  });

  it("doesn't go straight back to TurnPanel right after signing out (ticket #213)", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    only({ turnpanel: true, organization: "Northwind Studio" }, undefined, "/sign-in?signedOut=1");
    expect(await screen.findByRole("status")).toHaveTextContent("You're signed out.");
    expect(screen.getByRole("link", { name: /Continue with TurnPanel/ })).toHaveAttribute(
      "href",
      "/api/sign-in/turnpanel/start?purpose=signin&next=%2F",
    );
    expect(assign).not.toHaveBeenCalled();
  });

  it("says what to do when TurnPanel isn't available, instead of offering a password", async () => {
    only({ turnpanel: false });
    expect(
      await screen.findByText(/signs in only with TurnPanel, which isn't available right now/),
    ).toBeInTheDocument();
    expect(screen.getByText(/turnpanel signin-link/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).toBeNull();
  });

  it("doesn't send a new organization to setup on the web", async () => {
    only({ turnpanel: true }, { needsOwner: true, web: false });
    expect(await screen.findByText(/owner is made on the server with turnpanel setup/)).toBeInTheDocument();
  });
});
