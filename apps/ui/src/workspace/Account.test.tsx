import { fireEvent, screen, waitFor } from "@testing-library/react";
import { accountTools } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { AccountPage } from "./Account";

const off = (reason: string) => ({ available: false, reason });
const account = (over: Record<string, unknown> = {}) => ({
  connected: false,
  email: null,
  plan: null,
  connectedAt: null,
  checkedAt: null,
  stale: false,
  addon: { available: true, reason: null },
  features: {
    hostedModels: off("not_connected"),
    webSearch: off("not_connected"),
    tunnel: off("not_connected"),
    telemetryLink: off("not_connected"),
  },
  ...over,
});

const connected = (over: Record<string, unknown> = {}) =>
  account({
    connected: true,
    email: "sam@example.org",
    plan: "pro",
    features: {
      hostedModels: { available: true },
      webSearch: { available: true },
      tunnel: { available: true },
      telemetryLink: off("not_configured"),
    },
    ...over,
  });

describe("the account page", () => {
  it("says the connecting admin can now sign in with TurnPanel", async () => {
    renderPage(<AccountPage />, {
      tools: {
        "account.get": () => connected(),
        "people.turnpanelLink": () => ({
          linked: true,
          email: "sam@example.org",
          name: "Sam Rivera",
          linkedAt: "2026-10-28T09:00:00Z",
        }),
      },
      getJson: (p) => (p === "/api/sign-in/methods" ? { turnpanel: true } : { items: [] }),
    });
    expect(
      await screen.findByText("You can now sign in to this organization with TurnPanel, as sam@example.org."),
    ).toBeInTheDocument();
  });

  it("points to the profile when the person hasn't linked their account", async () => {
    renderPage(<AccountPage />, {
      tools: {
        "account.get": () => connected(),
        "people.turnpanelLink": () => ({ linked: false, email: null, name: null, linkedAt: null }),
      },
      getJson: (p) => (p === "/api/sign-in/methods" ? { turnpanel: true } : { items: [] }),
    });
    expect(await screen.findByText(/once you link your account from your profile/)).toBeInTheDocument();
  });

  it("says nothing about signing in when the organization doesn't offer it", async () => {
    renderPage(<AccountPage />, {
      tools: {
        "account.get": () => connected(),
        "people.turnpanelLink": () => ({ linked: false, email: null, name: null, linkedAt: null }),
      },
      getJson: (p) => (p === "/api/sign-in/methods" ? { turnpanel: false } : { items: [] }),
    });
    await screen.findByText("sam@example.org");
    expect(screen.queryByText(/sign in to this organization with TurnPanel/)).toBeNull();
  });

  it("offers to connect when the add-on is here", async () => {
    renderPage(<AccountPage />, { tools: { "account.get": () => account(), "people.me": () => null } });
    expect(await screen.findByRole("button", { name: "Connect a TurnPanel account" })).toBeInTheDocument();
  });

  it("says plainly that connecting needs the TurnPanel add-on, in place of the button", async () => {
    renderPage(<AccountPage />, {
      tools: {
        "account.get": () =>
          account({
            addon: { available: false, reason: accountTools.ADDON_MISSING },
            features: {
              hostedModels: off("addon_missing"),
              webSearch: off("addon_missing"),
              tunnel: off("addon_missing"),
              telemetryLink: off("addon_missing"),
            },
          }),
        "people.me": () => null,
      },
    });
    expect(await screen.findByText(accountTools.ADDON_MISSING)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect a TurnPanel account" })).toBeNull();
  });
});

it("offers remote access checkout immediately after account connection with the three-machine price", async () => {
  renderPage(<AccountPage />, {
    tools: {
      "account.get": () =>
        connected({
          features: {
            hostedModels: off("not_configured"),
            webSearch: { available: true },
            tunnel: {
              available: false,
              reason: "subscription_required",
              purchaseUrl: "https://account.example.org/account/plan",
            },
            telemetryLink: off("not_configured"),
          },
        }),
      "people.turnpanelLink": () => ({ linked: false }),
    },
  });
  expect(await screen.findByRole("link", { name: "Add remote access · $8/month" })).toHaveAttribute(
    "href",
    "https://account.example.org/account/plan",
  );
  expect(screen.getByText(/includes three machines/)).toBeVisible();
  expect(screen.getByRole("button", { name: "I've subscribed, refresh" })).toBeVisible();
});

it("refreshes entitlement on return from checkout and offers the next setup step", async () => {
  let paid = false;
  const { callTool } = renderPage(<AccountPage />, {
    tools: {
      "account.get": (input) => {
        if ((input as { refresh?: boolean }).refresh) paid = true;
        return connected({
          plan: "free",
          features: {
            hostedModels: off("not_configured"),
            webSearch: { available: true },
            tunnel: paid
              ? { available: true }
              : {
                  available: false,
                  reason: "subscription_required",
                  purchaseUrl: "https://account.example.org/account/plan",
                },
            telemetryLink: off("not_configured"),
          },
        });
      },
      "people.turnpanelLink": () => ({ linked: false }),
    },
  });
  await screen.findByRole("link", { name: "Add remote access · $8/month" });
  fireEvent.focus(window);
  expect(await screen.findByRole("link", { name: "Set up remote access" })).toHaveAttribute(
    "href",
    "/settings/remote",
  );
  await waitFor(() =>
    expect(callTool).toHaveBeenCalledWith("account.get", { refresh: true }, expect.anything()),
  );
  expect(screen.queryByText("free plan")).not.toBeInTheDocument();
});
