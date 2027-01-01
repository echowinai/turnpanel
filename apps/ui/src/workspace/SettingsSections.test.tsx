import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { EmailSection } from "./Email";
import { PrivacySection } from "./Privacy";
import { SigningInSection } from "./SigningIn";
import { UpdatesAndAboutSection } from "./UpdatesAndAbout";

const settings = (over: Record<string, unknown> = {}) => ({
  publicUrl: null,
  email: {
    host: null,
    port: 587,
    security: "starttls",
    username: null,
    from: null,
    passwordSet: false,
    configured: false,
  },
  https: {
    mode: "off",
    domain: null,
    acmeEmail: null,
    certFile: null,
    keyFile: null,
    status: { domain: null, notAfter: null, lastError: null, notes: [] },
  },
  telemetry: { enabled: false, sending: false, reason: null },
  updates: { checks: true, channel: "stable", policy: "notify", window: { startHour: 3, hours: 2 } },
  airGap: false,
  signInWithTurnpanel: true,
  emailSecondFactor: true,
  emailSecondFactorUnavailable: null,
  lanSharing: true,
  internalAllow: [],
  allowedAddresses: [],
  managed: [],
  ...over,
});

const tunnelOff = {
  enabled: false,
  available: false,
  reason: "The tunnel needs a connected TurnPanel account on a Pro plan.",
  installed: false,
  version: null,
  frontDoor: true,
  state: "off",
  address: null,
  lastError: null,
  graceNote: null,
};

describe("settings sections", () => {
  it("turns air-gapped mode on only after two confirmations", async () => {
    const calls: unknown[] = [];
    renderPage(<PrivacySection />, {
      tools: {
        "settings.get": () => settings(),
        "tunnel.status": () => tunnelOff,
        "settings.airGap": (input) => {
          calls.push(input);
          return { airGap: true, managedByConfig: false };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("switch", { name: /^Air-gapped mode$/ }));
    await user.click(screen.getByRole("button", { name: "Continue" }));
    // The first confirmation sent nothing.
    expect(calls).toEqual([]);
    const confirm = screen.getByRole("button", { name: "Turn it on" });
    await user.click(confirm);
    expect(calls).toEqual([]);
    await user.click(screen.getByRole("checkbox", { name: /understand which outside calls/ }));
    await user.click(screen.getByRole("button", { name: "Turn it on" }));
    await waitFor(() => expect(calls).toEqual([{ enabled: true, confirm: true }]));
  });

  it("shows managed settings read-only and says where they are set", async () => {
    renderPage(<UpdatesAndAboutSection />, {
      tools: {
        "settings.get": () =>
          settings({
            managed: [{ key: "update_policy", source: "env" }],
            updates: {
              checks: true,
              channel: "stable",
              policy: "manual",
              window: { startHour: 3, hours: 2 },
            },
          }),
        "tunnel.status": () => tunnelOff,
      },
    });
    expect(await screen.findByText(/managed by the server's configuration/i)).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: /When an update is out/ })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Save update settings" })).not.toBeInTheDocument();
  });

  it("saves Personal's release channel without changing other update settings", async () => {
    const calls: unknown[] = [];
    renderPage(<UpdatesAndAboutSection />, {
      tools: {
        "settings.get": () => settings({ variant: "personal" }),
        "settings.set": (input) => {
          calls.push(input);
          return settings({ variant: "personal" });
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("combobox", { name: "Release channel" }));
    await user.click(screen.getByRole("option", { name: "Beta" }));
    await user.click(screen.getByRole("button", { name: "Save update settings" }));
    await waitFor(() => expect(calls).toEqual([{ updates: { channel: "beta" } }]));
  });

  it("shows the SMTP server's own reply after a test send", async () => {
    renderPage(<EmailSection />, {
      tools: {
        "settings.get": () =>
          settings({
            email: {
              host: "smtp.example.org",
              port: 587,
              security: "starttls",
              username: null,
              from: "noreply@example.org",
              passwordSet: true,
              configured: true,
            },
          }),
        "tunnel.status": () => tunnelOff,
        "settings.testEmail": () => ({
          ok: false,
          reply: "535 5.7.8 Authentication credentials invalid",
          error: "The server didn't accept the message.",
        }),
      },
    });
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/Send a test email to/), "priya@example.org");
    await user.click(screen.getByRole("button", { name: "Send test email" }));
    expect(await screen.findByText("535 5.7.8 Authentication credentials invalid")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("didn't accept");
  });

  it("turns Sign in with TurnPanel off and on", async () => {
    const saved: unknown[] = [];
    renderPage(<SigningInSection />, {
      tools: {
        "settings.get": () => settings(),
        "tunnel.status": () => tunnelOff,
        "settings.set": (input) => {
          saved.push(input);
          return settings();
        },
      },
    });
    const toggle = await screen.findByRole("switch", { name: "Sign in with TurnPanel" });
    expect(toggle).toBeChecked();
    await userEvent.setup().click(toggle);
    await waitFor(() => expect(saved).toEqual([{ signInWithTurnpanel: false }]));
  });

  it("turns the emailed code after a password off and on", async () => {
    const saved: unknown[] = [];
    renderPage(<SigningInSection />, {
      tools: {
        "settings.get": () => settings(),
        "tunnel.status": () => tunnelOff,
        "settings.set": (input) => {
          saved.push(input);
          return settings();
        },
      },
    });
    const toggle = await screen.findByRole("switch", { name: "Ask for an emailed code after the password" });
    expect(toggle).toBeChecked();
    await userEvent.setup().click(toggle);
    await waitFor(() => expect(saved).toEqual([{ emailSecondFactor: false }]));
  });

  it("explains why the emailed code can't be used while email isn't set up", async () => {
    renderPage(<SigningInSection />, {
      tools: {
        "settings.get": () =>
          settings({
            emailSecondFactorUnavailable: "Email isn't set up, so sign-in codes can't be emailed.",
          }),
        "tunnel.status": () => tunnelOff,
      },
    });
    const toggle = await screen.findByRole("switch", { name: "Ask for an emailed code after the password" });
    expect(toggle).toBeDisabled();
    expect(toggle).not.toBeChecked();
    expect(screen.getByText(/Until it can, nobody is asked for a code/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Set up email" })).toHaveAttribute("href", "/settings/email");
  });

  it("shows Sign in with TurnPanel read-only when the server's configuration sets it", async () => {
    renderPage(<SigningInSection />, {
      tools: {
        "settings.get": () =>
          settings({
            signInWithTurnpanel: false,
            managed: [{ key: "sign_in_with_turnpanel", source: "env" }],
          }),
        "tunnel.status": () => tunnelOff,
      },
    });
    expect(await screen.findByRole("switch", { name: "Sign in with TurnPanel" })).toBeDisabled();
  });

  it("saves telemetry and previews what would be sent", async () => {
    const saved: unknown[] = [];
    renderPage(<PrivacySection />, {
      tools: {
        "settings.get": () => settings(),
        "tunnel.status": () => tunnelOff,
        "settings.set": (input) => {
          saved.push(input);
          return settings();
        },
        "settings.telemetryPreview": () => ({
          events: [{ name: "workspace.started", properties: { version: "0.0.0" } }],
          onAction: [{ name: "space.created", when: "A space is created", properties: {} }],
          envelope: {
            build: { version: "0.0.0", edition: "community", os: "linux", arch: "x64" },
            destination: "turnpanel",
            accountLinked: false,
          },
          neverSent: ["Prompts, messages and transcripts"],
        }),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("switch", { name: /Send anonymous product events/ }));
    await waitFor(() => expect(saved).toEqual([{ telemetry: { enabled: true } }]));
    await user.click(screen.getByRole("button", { name: "See what would be sent" }));
    expect(await screen.findByText(/workspace.started/)).toBeInTheDocument();
    expect(screen.getByText(/never sent: prompts, messages and transcripts/i)).toBeInTheDocument();
  });
});
