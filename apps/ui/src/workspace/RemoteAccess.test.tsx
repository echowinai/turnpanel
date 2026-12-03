import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { accountTools } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import { renderPage } from "../testing/harness";
import { AddressBlock, DomainsBlock, TunnelBlock } from "./RemoteAccess";

const tunnel = (over: Record<string, unknown> = {}) => ({
  enabled: false,
  available: true,
  reason: null,
  installed: true,
  version: "1.0.0",
  frontDoor: true,
  state: "off",
  address: null,
  lastError: null,
  name: null,
  nameEditable: true,
  suggestedName: "acme-studio",
  ...over,
});

const account = (over: Record<string, unknown> = {}) => ({
  connected: true,
  email: "sam@example.org",
  plan: "pro",
  connectedAt: null,
  checkedAt: null,
  stale: false,
  addon: { available: true, reason: null },
  features: {},
  ...over,
});

describe("your own domains", () => {
  it("adds a domain, shows the CNAME to set and where to pay, and removes it", async () => {
    let domains: Record<string, unknown>[] = [];
    const calls: string[] = [];
    const view = (hostname: string, state: string) => ({
      hostname,
      target: "studio.tunnel.example.test",
      paid: state !== "awaiting_payment",
      state,
      records:
        state === "active" ? [] : [{ type: "CNAME", name: hostname, value: "studio.tunnel.example.test" }],
      error: null,
      createdAt: 1,
    });
    renderPage(<DomainsBlock />, {
      tools: {
        "tunnel.status": () =>
          tunnel({
            enabled: true,
            state: "connected",
            name: "studio",
            address: "studio.tunnel.example.test",
          }),
        "tunnel.domains.list": () => ({ domains, payUrl: "https://pay.example.test/domains" }),
        "tunnel.domains.add": (raw: unknown) => {
          const { hostname } = raw as { hostname: string };
          calls.push(`add ${hostname}`);
          domains = [view(hostname, "awaiting_payment")];
          return { domains, payUrl: "https://pay.example.test/domains" };
        },
        "tunnel.domains.remove": (raw: unknown) => {
          calls.push(`remove ${(raw as { hostname: string }).hostname}`);
          domains = [];
          return { domains, payUrl: "https://pay.example.test/domains" };
        },
      },
    });
    const user = userEvent.setup();
    await user.type(await screen.findByRole("textbox", { name: "Add a domain" }), "App.Example.com");
    await user.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(calls).toEqual(["add app.example.com"]));
    expect(await screen.findByText("app.example.com")).toBeInTheDocument();
    expect(screen.getByText("Not paid for yet")).toBeInTheDocument();
    expect(screen.getByText("CNAME app.example.com → studio.tunnel.example.test")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Pay" })).toHaveAttribute(
      "href",
      "https://pay.example.test/domains",
    );
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(calls).toEqual(["add app.example.com", "remove app.example.com"]));
  });

  it("isn't shown before the tunnel has an address", async () => {
    renderPage(<DomainsBlock />, { tools: { "tunnel.status": () => tunnel() } });
    await waitFor(() => expect(screen.queryByText("Use your own domain")).toBeNull());
  });
});

describe("the tunnel card", () => {
  it("starts account verification and shows checkout on the same page", async () => {
    let connected = false;
    const purchaseUrl = "https://account.example.org/account/plan";
    renderPage(<TunnelBlock />, {
      tools: {
        "tunnel.status": () => tunnel({ available: false }),
        "account.get": () =>
          connected
            ? account({
                features: { tunnel: { available: false, reason: "subscription_required", purchaseUrl } },
              })
            : account({ connected: false, plan: null }),
        "account.connect": (raw: unknown) => {
          const input = raw as { action: string };
          if (input.action === "start") {
            return {
              status: "pending",
              attemptId: "attempt-1",
              userCode: "ABCD-EFGH",
              verificationUri: "https://account.example.org/device",
              interval: 2,
            };
          }
          connected = true;
          return { status: "connected" };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Enable remote access" }));
    expect(await screen.findByText("ABCD-EFGH")).toBeInTheDocument();
    expect(
      await screen.findByRole("link", { name: "Add remote access · $8/month" }, { timeout: 4000 }),
    ).toHaveAttribute("href", purchaseUrl);
    expect(screen.queryByRole("switch", { name: "Remote access" })).toBeNull();
  });

  it("explains when the build has no add-on", async () => {
    renderPage(<TunnelBlock />, {
      tools: {
        "tunnel.status": () => tunnel({ available: false, reason: accountTools.ADDON_MISSING }),
        "account.get": () => account({ connected: false }),
      },
    });
    expect(await screen.findByText(accountTools.ADDON_MISSING)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enable remote access" })).toBeNull();
  });

  it("picks an address: suggests a name, checks it as you type, and claims it", async () => {
    const calls: { tool: string; name: string }[] = [];
    renderPage(<TunnelBlock />, {
      tools: {
        "tunnel.status": () => tunnel(),
        "account.get": () => account({ plan: "free" }),
        "tunnel.checkName": (raw: unknown) => {
          const input = raw as { name: string };
          calls.push({ tool: "check", name: input.name });
          return input.name === "taken-name"
            ? { name: input.name, hostname: null, available: false, reason: "That name is taken." }
            : {
                name: input.name,
                hostname: `${input.name}.tunnel.example.test`,
                available: true,
                reason: null,
              };
        },
        "tunnel.claim": (raw: unknown) => {
          const input = raw as { name: string };
          calls.push({ tool: "claim", name: input.name });
          return tunnel({
            enabled: true,
            state: "starting",
            name: input.name,
            address: `${input.name}.tunnel.example.test`,
          });
        },
      },
    });
    const field = await screen.findByRole("textbox", { name: "Pick your address" });
    expect(field).toHaveValue("acme-studio");
    // No switch before there is an address to turn on.
    expect(screen.queryByRole("switch", { name: "Remote access" })).toBeNull();
    expect(await screen.findByText("Free: acme-studio.tunnel.example.test")).toBeInTheDocument();

    const user = userEvent.setup();
    await user.clear(field);
    await user.type(field, "taken-name");
    expect(await screen.findByText("That name is taken.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use this address" })).toBeDisabled();

    await user.clear(field);
    await user.type(field, "ada-studio");
    expect(await screen.findByText("Free: ada-studio.tunnel.example.test")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Use this address" }));
    await waitFor(() => expect(calls.at(-1)).toEqual({ tool: "claim", name: "ada-studio" }));
  });

  it("turns the tunnel on with its switch once it has an address", async () => {
    const calls: string[] = [];
    renderPage(<TunnelBlock />, {
      tools: {
        "tunnel.status": () =>
          tunnel({ name: "studio", address: "studio.tunnel.example.test", suggestedName: null }),
        "account.get": () => account(),
        "tunnel.enable": () => {
          calls.push("enable");
          return tunnel({ enabled: true, state: "starting" });
        },
      },
    });
    const toggle = await screen.findByRole("switch", { name: "Remote access" });
    expect(toggle).not.toBeChecked();
    expect(screen.getByText("Off")).toBeInTheDocument();
    await userEvent.setup().click(toggle);
    await waitFor(() => expect(calls).toEqual(["enable"]));
  });

  it("changes and releases the address", async () => {
    const calls: string[] = [];
    renderPage(<TunnelBlock />, {
      tools: {
        "tunnel.status": () =>
          tunnel({
            enabled: true,
            state: "connected",
            name: "studio",
            address: "studio.tunnel.example.test",
            suggestedName: null,
          }),
        "account.get": () => account(),
        "tunnel.checkName": (raw: unknown) => {
          const { name } = raw as { name: string };
          return { name, hostname: `${name}.tunnel.example.test`, available: true, reason: null };
        },
        "tunnel.rename": (raw: unknown) => {
          const input = raw as { name: string };
          calls.push(`rename ${input.name}`);
          return tunnel({
            enabled: true,
            state: "connected",
            name: input.name,
            address: `${input.name}.tunnel.example.test`,
          });
        },
        "tunnel.release": () => {
          calls.push("release");
          return tunnel();
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Change" }));
    const field = screen.getByRole("textbox", { name: "New name" });
    expect(screen.getByText(/studio\.tunnel\.example\.test stops working at once/)).toBeInTheDocument();
    await user.clear(field);
    await user.type(field, "studio-two");
    await screen.findByText("Free: studio-two.tunnel.example.test");
    await user.click(screen.getByRole("button", { name: "Change address" }));
    await waitFor(() => expect(calls).toEqual(["rename studio-two"]));

    await user.click(await screen.findByRole("button", { name: "Release" }));
    await user.click(await screen.findByRole("button", { name: "Release" }));
    await waitFor(() => expect(calls).toEqual(["rename studio-two", "release"]));
  });

  it("leaves a TurnPanel Cloud computer's name to the TurnPanel account", async () => {
    renderPage(<TunnelBlock />, {
      tools: {
        "tunnel.status": () =>
          tunnel({
            enabled: true,
            managed: true,
            nameEditable: false,
            state: "connected",
            name: "lab",
            address: "lab.tunnel.example.test",
            suggestedName: null,
          }),
        "account.get": () => account(),
      },
    });
    expect(await screen.findByText(/Managed by TurnPanel Cloud/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Release" })).toBeNull();
  });

  it("says organization on TurnPanel Server", async () => {
    renderPage(<TunnelBlock />, {
      getJson: (path) => {
        if (path === "/api/sign-in/methods") return { turnpanel: true, personal: false, password: true };
        throw new Error("unexpected call");
      },
      tools: { "tunnel.status": () => tunnel(), "account.get": () => account() },
    });
    expect(
      await screen.findByText(
        "Your account includes remote access. Choose a unique address for this computer.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Reach this organization from anywhere")).toBeInTheDocument();
  });

  it("shows the address with Copy and Open once it's connected", async () => {
    renderPage(<TunnelBlock />, {
      tools: {
        "tunnel.status": () =>
          tunnel({ enabled: true, state: "connected", address: "studio.tunnel.example.test" }),
        "account.get": () => account(),
      },
    });
    expect(await screen.findByText("studio.tunnel.example.test")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Remote access" })).toBeChecked();
    expect(screen.getByText("On")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open" })).toHaveAttribute(
      "href",
      "https://studio.tunnel.example.test",
    );
  });
});

describe("the address card", () => {
  it("lets an admin choose the tunnel and displays the updated primary address", async () => {
    const domain = { url: "https://app.example.com", source: "domain" };
    const relay = { url: "https://studio.tunnel.example.test", source: "tunnel" };
    const options = [domain, relay];
    let current = domain;
    const choose = vi.fn(() => {
      current = relay;
      return { ...current, options };
    });
    renderPage(<AddressBlock />, {
      tools: {
        "reaching.address": () => ({ ...current, options }),
        "reaching.setAddress": choose,
      },
    });
    const user = userEvent.setup();
    const select = await screen.findByRole("combobox", { name: "Primary address" });
    expect(select).toHaveTextContent(domain.url);
    await user.click(select);
    await user.click(await screen.findByRole("option", { name: relay.url }));
    expect(choose).toHaveBeenCalledWith({ url: relay.url }, expect.anything());
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Primary address" })).toHaveTextContent(relay.url),
    );
  });

  it.each([
    ["domain", "https://turnpanel.example.org", "Your own domain is set"],
    ["tunnel", "https://sam-studio.tunnel.example.org", "The tunnel serves this address"],
    ["local", "http://192.168.1.20:7337", "Turn on the tunnel or add a domain to reach it from outside"],
  ])("shows the %s address and why it is the one in use", async (source, url, why) => {
    renderPage(<AddressBlock />, {
      tools: { "reaching.address": () => ({ url, source, options: [{ url, source }] }) },
    });
    expect(await screen.findByText(url)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(why))).toBeInTheDocument();
  });
});

it("offers the paid add-on and a refresh after checkout instead of an unusable tunnel switch", async () => {
  renderPage(<TunnelBlock />, {
    tools: {
      "tunnel.status": () => tunnel({ available: false, reason: "Remote access requires a subscription." }),
      "account.get": () =>
        account({
          features: {
            tunnel: {
              available: false,
              reason: "subscription_required",
              purchaseUrl: "https://account.example.org/account/plan",
            },
          },
        }),
    },
  });
  expect(await screen.findByRole("link", { name: "Add remote access · $8/month" })).toHaveAttribute(
    "href",
    "https://account.example.org/account/plan",
  );
  expect(screen.getByRole("button", { name: "I've subscribed, refresh" })).toBeInTheDocument();
  expect(screen.queryByRole("switch", { name: "Remote access" })).toBeNull();
});

it("rechecks an unchanged address after returning from an extra-computer purchase", async () => {
  let full = true;
  renderPage(<TunnelBlock />, {
    tools: {
      "account.get": () =>
        account({
          features: { tunnel: { available: true, purchaseUrl: "https://account.example.org/account/plan" } },
        }),
      "tunnel.status": () => tunnel(),
      "tunnel.checkName": () => {
        if (full) throw new Error("Your included computers are all in use.");
        return {
          name: "acme-studio",
          hostname: "acme-studio.tunnel.example.org",
          available: true,
          reason: null,
        };
      },
    },
  });
  await screen.findByText("Your included computers are all in use.");
  expect(screen.getByRole("button", { name: "Use this address" })).toBeDisabled();
  full = false;
  fireEvent.focus(window);
  await waitFor(() => expect(screen.getByRole("button", { name: "Use this address" })).toBeEnabled());
  expect(screen.getByRole("textbox", { name: "Pick your address" })).toHaveValue("acme-studio");
});
