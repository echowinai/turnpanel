import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { accountTools } from "@turnpanel/api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HOST_UNDERSTOOD } from "../spaces/NewSpaceDialog";
import { makeSpace, marketing, owner, superSpace } from "../testing/fixtures";
import { renderPage, type ToolHandler } from "../testing/harness";
import {
  AgentsPage,
  DonePage,
  EmailPage,
  HarnessesPage,
  ImportPage,
  OwnerPage,
  SignInPage,
  WelcomePage,
} from "./pages";
import { FirstSpacePage } from "./pages/FirstSpacePage";
import { InvitePage } from "./pages/InvitePage";
import { MachinePage } from "./pages/MachinePage";
import { ModelsPage } from "./pages/ModelsPage";
import { ReachingPage } from "./pages/ReachingPage";
import { SetupLayout } from "./SetupLayout";
import { readMarks } from "./steps";

const routes = [
  {
    path: "/setup",
    element: <SetupLayout />,
    children: [
      { path: "welcome", element: <WelcomePage /> },
      { path: "owner", element: <OwnerPage /> },
      { path: "machine", element: <MachinePage /> },
      { path: "email", element: <EmailPage /> },
      { path: "reaching", element: <ReachingPage /> },
      { path: "models", element: <ModelsPage /> },
      { path: "agents", element: <AgentsPage /> },
      { path: "first-space", element: <FirstSpacePage /> },
      { path: "sign-in", element: <SignInPage /> },
      { path: "harnesses", element: <HarnessesPage /> },
      { path: "done", element: <DonePage /> },
      { path: "invite", element: <InvitePage /> },
      { path: "import", element: <ImportPage /> },
    ],
  },
  { path: "/spaces/:id/jobs/new", element: <p>New job page</p> },
  { path: "/sign-in", element: <p>Sign in page</p> },
  { path: "/", element: <p>Home</p> },
];

const settings = (overrides: { configured?: boolean; mode?: string } = {}) => ({
  publicUrl: null,
  email: {
    host: overrides.configured ? "smtp.example.org" : null,
    port: 587,
    security: "starttls",
    username: null,
    from: overrides.configured ? "TurnPanel <hi@example.org>" : null,
    passwordSet: false,
    configured: overrides.configured ?? false,
  },
  https: {
    mode: overrides.mode ?? "off",
    domain: null,
    acmeEmail: null,
    certFile: null,
    keyFile: null,
    status: { domain: null, notAfter: null, lastError: null, notes: [] },
  },
  telemetry: { enabled: false, sending: false, reason: null },
  updates: { checks: true, channel: "stable", policy: "notify", window: { startHour: 3, hours: 2 } },
  airGap: false,
  internalAllow: [],
  allowedAddresses: [],
  managed: [],
});

const machine = (imageReady = true, extra: Record<string, unknown> = {}) => ({
  teamLinks: null,
  localModels: {
    eligible: false,
    reason: "This computer has no dedicated graphics card.",
    recommended: null,
  },
  platform: "darwin",
  arch: "arm64",
  vms: {
    available: true,
    reason: null,
    howToFix: null,
    gpu: false,
  },
  memory: {
    totalMiB: 16384,
    freeMiB: 8000,
  },
  cpus: 8,
  gpu: {
    name: null,
    memoryMiB: null,
  },
  disk: {
    dataDir: "/data",
    freeGiB: 200,
    totalGiB: 500,
  },
  diskEncryption: {
    state: "off",
    howToEnable: "Open System Settings, Privacy & Security, FileVault, and turn it on.",
  },
  baseImage: {
    current: imageReady ? "base-2026.11.1" : null,
    kept: [],
    available: null,
    downloadUnavailable: null,
    download: {
      state: "idle",
      version: null,
      receivedBytes: 0,
      totalBytes: null,
      error: null,
    },
  },
  ...extra,
});

const noV1 = () => ({
  found: false,
  alreadyImported: false,
  agentsRoots: [],
  appData: null,
  summary: { spaces: 0, people: 0, conversations: 0, scripts: 0, apps: 0, schedules: 0, models: 0, bytes: 0 },
  canRunSpaces: true,
});

const v1 = () => ({
  ...noV1(),
  found: true,
  summary: {
    spaces: 5,
    people: 3,
    conversations: 4,
    scripts: 1,
    apps: 1,
    schedules: 5,
    models: 1,
    bytes: 2048,
  },
});

const base: Record<string, ToolHandler> = {
  "machine.get": () => machine(false),
  "settings.get": () => settings(),
  "account.get": () => ({
    connected: false,
    email: null,
    plan: null,
    connectedAt: null,
    checkedAt: null,
    stale: false,
    features: {},
  }),
  "tunnel.status": () => ({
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
  }),
  "models.list": () => ({ items: [], hostedModels: { available: false, reason: "not_connected" } }),
  "spaces.list": () => ({ items: [] }),
  "people.list": () => ({ items: [{ id: "usr_1" }] }),
  "import.detect": noV1,
  "harnesses.list": () => ({
    items: [
      { id: "pi", label: "pi", installed: true },
      { id: "claude-code", label: "Claude Code", installed: false },
    ],
  }),
};

const withOwner = { getJson: () => ({ needsOwner: false }) };
const heading = () => screen.findByRole("heading", { level: 1 });

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe("the setup pages", () => {
  it("keeps a malformed batch intact without adding or inviting anyone", async () => {
    const invite = vi.fn();
    renderPage(<p />, {
      routes,
      path: "/setup/invite",
      ...withOwner,
      tools: { ...base, "people.invites": () => ({ items: [] }), "people.invite": invite },
    });
    const input = await screen.findByLabelText(/Email addresses/);
    const batch = "Sam Sample <sam@example.org>, Taylor at example";
    await userEvent.type(input, batch);
    await userEvent.click(screen.getByRole("button", { name: "Add to the list" }));
    expect(input).toHaveValue(batch);
    expect(screen.queryByRole("list", { name: "To invite" })).toBeNull();
    expect(invite).not.toHaveBeenCalled();
  });

  it("omits the tunnel when the add-on is absent", async () => {
    renderPage(<p />, {
      routes,
      path: "/setup/reaching",
      ...withOwner,
      tools: { ...base, "tunnel.status": () => ({ enabled: false, reason: accountTools.ADDON_MISSING }) },
    });
    await screen.findByRole("radio", { name: /Local network only/ });
    expect(screen.queryByText(/the tunnel/i)).toBeNull();
    expect(screen.queryByRole("radio", { name: /TurnPanel tunnel/ })).toBeNull();
  });

  it.each([
    ["server", "harnesses", "picnic", "1 model"],
    ["personal", "models", "picnic, meadow", "2 models"],
  ])("reports the saved provider count during %s setup", async (variant, step, models, count) => {
    renderPage(<p />, {
      routes,
      path: `/setup/${step}`,
      getJson: () => ({ needsOwner: false, variant }),
      tools: {
        ...base,
        "spaces.list": () => ({ items: [superSpace] }),
        "providers.list": () => ({ items: [], presets: [] }),
        "providers.set": (input) => input,
      },
    });
    if (step === "harnesses")
      await userEvent.click(await screen.findByRole("button", { name: "Add a model" }));
    await userEvent.type(await screen.findByLabelText("Provider name"), "setup-loopback");
    await userEvent.type(screen.getByLabelText("Address"), "http://127.0.0.1:9000/v1");
    await userEvent.type(screen.getByLabelText(/Models to offer/), models);
    await userEvent.click(screen.getByRole("button", { name: "Save provider" }));
    expect(await screen.findByText(`Saved: setup-loopback (${count}).`)).toBeVisible();
  });

  it.each([
    ["server", "harnesses"],
    ["personal", "models"],
  ])("connects Pi explicitly in Computer during %s setup", async (variant, step) => {
    let configured = false;
    const preset = {
      name: "sample",
      label: "Sample",
      kind: "openai_compatible",
      baseUrl: "https://models.example.org/v1",
      model: { id: "picnic" },
    };
    const connect = vi.fn((input: unknown) => {
      configured = true;
      return input;
    });
    const settingsSet = vi.fn((input: unknown) => input);
    renderPage(<p />, {
      routes,
      path: `/setup/${step}`,
      getJson: () => ({ needsOwner: false, variant }),
      tools: {
        ...base,
        "spaces.list": () => ({
          items: [makeSpace({ id: "spc_director", name: "Director", kind: "director" }), superSpace],
        }),
        "providers.list": () => ({ items: [], presets: [preset] }),
        "providers.set": connect,
        "space.settings.get": () => ({}),
        "space.settings.set": settingsSet,
        "models.list": (input) => ({
          items:
            configured && (input as { spaceId: string }).spaceId === superSpace.id
              ? [{ id: "sample/picnic", kind: "provider", state: "available", name: "Picnic" }]
              : [],
        }),
      },
    });
    if (step === "harnesses") {
      await userEvent.click(await screen.findByRole("button", { name: "Add a model" }));
      expect(screen.getByLabelText("Provider name")).toHaveFocus();
    }
    const chooser = await screen.findByRole("combobox", { name: "Pi provider" });
    expect(screen.queryByRole("button", { name: "Set as Pi default" })).toBeNull();
    await userEvent.click(chooser);
    await userEvent.click(await screen.findByRole("option", { name: /Sample/ }));
    const button = await screen.findByRole("button", { name: "Set as Pi default" });
    expect(connect).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    await waitFor(() => expect(button).toBeEnabled());
    await userEvent.click(button);
    expect(connect.mock.calls[0]?.[0]).toMatchObject({
      spaceId: superSpace.id,
      clearKey: true,
      createOnly: true,
    });
    await waitFor(() =>
      expect(settingsSet.mock.calls[0]?.[0]).toMatchObject({
        defaultHarnessModel: { harness: "pi", model: "sample/picnic" },
      }),
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled());
  });

  it("starts at the welcome page when there is no owner, and leads to the account page", async () => {
    renderPage(<p />, { routes, path: "/setup", tools: base, getJson: () => ({ needsOwner: true }) });
    expect((await heading()).textContent).toBe("Welcome to Server Edition");
    expect(screen.getByRole("link", { name: "Move from another TurnPanel" })).toHaveAttribute(
      "href",
      "/setup/move",
    );
    await userEvent.click(screen.getByRole("button", { name: "Get started" }));
    expect((await heading()).textContent).toBe("Create the admin account");
  });

  it("records Welcome as done when moving on, so the step list shows it passed", async () => {
    renderPage(<p />, { routes, path: "/setup", tools: base, getJson: () => ({ needsOwner: true }) });
    await heading();
    await userEvent.click(screen.getByRole("button", { name: "Get started" }));
    await heading();
    expect(readMarks().welcome).toBe("done");
  });

  it("marks a skipped step in the step list differently from one still to do", async () => {
    window.localStorage.setItem("turnpanel.setup.steps", JSON.stringify({ reaching: "skipped" }));
    renderPage(<p />, { routes, path: "/setup/email", ...withOwner, tools: base });
    await heading();
    const list = screen.getByRole("navigation", { name: "Setup steps" });
    expect(within(list).getByText("(skipped)").closest("li")).toHaveTextContent("Address and HTTPS");
    expect(within(list).getByText("Invite your team").closest("li")).not.toHaveTextContent(
      /skipped|complete/,
    );
  });

  it("offers receiving on Personal's Welcome without an owner-account page", async () => {
    renderPage(<p />, {
      routes,
      path: "/setup/welcome?token=setup-token",
      tools: base,
      getJson: () => ({ needsOwner: false, variant: "personal" }),
    });
    expect((await heading()).textContent).toBe("Welcome to TurnPanel");
    expect(screen.getByRole("link", { name: "Move from another TurnPanel" })).toHaveAttribute(
      "href",
      "/setup/move?token=setup-token",
    );
  });

  it("moves focus to each page's heading", async () => {
    renderPage(<p />, { routes, path: "/setup/welcome", tools: base, getJson: () => ({ needsOwner: true }) });
    const h = await heading();
    expect(document.activeElement).toBe(h);
  });

  it("keeps people without an owner away from pages that need one", async () => {
    renderPage(<p />, { routes, path: "/setup/machine", tools: base, getJson: () => ({ needsOwner: true }) });
    expect((await heading()).textContent).toBe("Welcome to Server Edition");
    expect(screen.getByRole("link", { name: "Move from another TurnPanel" })).toHaveAttribute(
      "href",
      "/setup/move",
    );
  });

  it("shows the password rule and says passkeys need HTTPS", async () => {
    renderPage(<p />, { routes, path: "/setup/owner", tools: base, getJson: () => ({ needsOwner: true }) });
    await heading();
    expect(screen.getByText(/At least 12 characters \(0 of 12\)/)).toBeInTheDocument();
    expect(screen.getByText(/Passkeys need HTTPS/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/^Password/), "short");
    expect(screen.getByText(/\(5 of 12\)/)).toBeInTheDocument();
  });

  it("creates the owner, which signs them in, with no second sign-in", async () => {
    const { postJson } = renderPage(<p />, {
      routes,
      path: "/setup/owner",
      tools: { ...base, "machine.get": () => machine(false) },
      getJson: () => ({ needsOwner: true }),
    });
    await userEvent.type(await screen.findByLabelText(/^Organization name/), "Northwind Studio");
    await userEvent.type(screen.getByLabelText("Your name"), "Sam Rivera");
    await userEvent.type(screen.getByLabelText("Email"), "sam@example.org");
    await userEvent.type(screen.getByLabelText(/^Password/), "correct horse battery");
    await userEvent.click(screen.getByRole("button", { name: "Create account and sign in" }));
    expect(postJson).toHaveBeenCalledWith(
      "/api/v1/setup",
      expect.objectContaining({
        name: "Sam Rivera",
        email: "sam@example.org",
        organization: "Northwind Studio",
      }),
    );
    // The server starts the session itself: from outside, a password sign-in would be refused (identity.md §3).
    expect(postJson.mock.calls.map((c) => c[0])).toEqual(["/api/v1/setup"]);
  });

  it("says in plain words when creating the account fails", async () => {
    renderPage(<p />, {
      routes,
      path: "/setup/owner",
      tools: base,
      getJson: () => ({ needsOwner: true }),
      postJson: () => {
        throw new Error("That password is too short. Use at least 12 characters.");
      },
    });
    await userEvent.type(await screen.findByLabelText(/^Organization name/), "Northwind Studio");
    await userEvent.type(screen.getByLabelText("Your name"), "Sam Rivera");
    await userEvent.type(screen.getByLabelText("Email"), "sam@example.org");
    await userEvent.type(screen.getByLabelText(/^Password/), "correct horse battery");
    await userEvent.click(screen.getByRole("button", { name: "Create account and sign in" }));
    expect(await screen.findByText(/That password is too short/)).toBeInTheDocument();
  });

  it("names the computer on the machine step, suggesting the owner's computer while it has no name", async () => {
    const renamed: unknown[] = [];
    renderPage(<p />, {
      routes,
      path: "/setup/machine",
      ...withOwner,
      tools: {
        ...base,
        "machine.get": () => machine(true),
        "spaces.list": () => ({ items: [makeSpace({ id: "spc_host", name: "Computer", kind: "super" })] }),
        "spaces.update": (input, ctx) => void renamed.push({ input, space: ctx.space }),
      },
    });
    const field = await screen.findByLabelText(/Name this computer/);
    await waitFor(() => expect(field).toHaveValue("Sam's computer"));
    await userEvent.clear(field);
    await userEvent.type(field, "Studio Mac");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(renamed).toEqual([{ input: { name: "Studio Mac" }, space: "spc_host" }]));
  });

  it("keeps a computer's name, saving nothing when it isn't changed", async () => {
    const renamed: unknown[] = [];
    const { router } = renderPage(<p />, {
      routes,
      path: "/setup/machine",
      ...withOwner,
      tools: {
        ...base,
        "machine.get": () => machine(true),
        "spaces.list": () => ({ items: [makeSpace({ id: "spc_host", name: "Robin's Mac", kind: "super" })] }),
        "spaces.update": (input) => void renamed.push(input),
      },
    });
    await waitFor(async () =>
      expect(await screen.findByLabelText(/Name this computer/)).toHaveValue("Robin's Mac"),
    );
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(router.state.location.pathname).not.toBe("/setup/machine"));
    expect(renamed).toEqual([]);
  });

  it("resumes from what the server says on /setup", async () => {
    // Owner exists, the base image is on the machine and email is configured: HTTPS is the first open page.
    const { router } = renderPage(<p />, {
      routes,
      path: "/setup",
      ...withOwner,
      tools: {
        ...base,
        "machine.get": () => machine(true),
        "settings.get": () => settings({ configured: true }),
      },
    });
    expect((await heading()).textContent).toBe("Reaching it");
    expect(router.state.location.pathname).toBe("/setup/reaching");
  });

  it("sends a finished setup to the first space", async () => {
    const { router } = renderPage(<p />, {
      routes,
      path: "/setup",
      ...withOwner,
      tools: {
        ...base,
        "machine.get": () => machine(true),
        "settings.get": () => settings({ configured: true, mode: "acme" }),
        "models.list": () => ({
          items: [{ id: "a/b", name: "b", kind: "provider", state: "available", provider: "anthropic" }],
        }),
        "spaces.list": () => ({ items: [marketing] }),
        "people.list": () => ({ items: [{ id: "1" }, { id: "2" }] }),
      },
    });
    expect(await screen.findByText("New job page")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs/new`);
  });

  it("replays a finished setup from the welcome page, leaving out the owner page", async () => {
    const { router } = renderPage(<p />, {
      routes,
      path: "/setup?replay=1",
      ...withOwner,
      tools: {
        ...base,
        "machine.get": () => machine(true),
        "settings.get": () => settings({ configured: true, mode: "acme" }),
        "models.list": () => ({
          items: [{ id: "a/b", name: "b", kind: "provider", state: "available", provider: "anthropic" }],
        }),
        "spaces.list": () => ({ items: [marketing] }),
        "people.list": () => ({ items: [{ id: "1" }, { id: "2" }] }),
      },
    });
    // A finished setup would go straight to the first space; replaying starts at the welcome page.
    await userEvent.click(await screen.findByRole("button", { name: "Get started" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/setup/machine"));
    expect(screen.queryByText("Create your account")).toBeNull();
  });

  it("gives the Linux owner a direct path when both isolation options are unavailable", async () => {
    renderPage(<p />, {
      routes,
      path: "/setup/machine",
      ...withOwner,
      tools: {
        ...base,
        "machine.get": () =>
          machine(false, {
            platform: "linux",
            vms: { available: false, reason: "Missing KVM" },
            containers: { available: false, reason: "Missing namespaces" },
          }),
      },
    });
    const warning = await screen.findByText(/check the requirements in Details/);
    expect(screen.queryByText(/ask an administrator to enable containers/i)).toBeNull();
    await userEvent.click(within(warning).getByText("Details"));
    expect(screen.getByText(/Missing namespaces/)).toHaveAttribute("open");
  });
  it("shows a paired container node without prompting for a local VM image", async () => {
    renderPage(<p />, {
      routes,
      path: "/setup/machine",
      ...withOwner,
      tools: { ...base, "machine.get": () => machine(false, { containerNode: "node_lab" }) },
    });
    expect(await screen.findByText("Paired Linux node")).toBeInTheDocument();
    expect(screen.queryByText("Space VMs")).toBeNull();
    expect(screen.queryByRole("button", { name: "Download the base image" })).toBeNull();
    expect(screen.queryByLabelText("Sandbox download")).toBeNull();
  });

  it("reports the machine's real readings", async () => {
    renderPage(<p />, { routes, path: "/setup/machine", ...withOwner, tools: base });
    expect(await screen.findByText("Space VMs")).toBeInTheDocument();
    expect(screen.getByText("Disk encryption is off.")).toBeInTheDocument();
    expect(screen.getByText(/Open System Settings/)).toBeInTheDocument();
    expect(screen.getByText("8 cores")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download the base image" })).toBeInTheDocument();
  });

  it("skips an optional page and goes back to it", async () => {
    const { router } = renderPage(<p />, { routes, path: "/setup/email", ...withOwner, tools: base });
    expect(await heading()).toHaveTextContent("Email");
    // Nothing is configured, so the primary action waits and skipping is the plain way on.
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Skip for now" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Agents and the first space" }),
    ).toBeInTheDocument();
    expect(readMarks().email).toBe("skipped");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Email" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/setup/email");
  });

  it("shows the progress as words and marks the current step", async () => {
    renderPage(<p />, { routes, path: "/setup/email", ...withOwner, tools: base });
    await heading();
    expect(screen.getByText(/Step 4 of 8: Email/)).toBeInTheDocument();
    expect(screen.getByText("Admin account, done")).toBeInTheDocument();
  });

  it("lists the steps beside the page and marks the current one", async () => {
    renderPage(<p />, { routes, path: "/setup/email", ...withOwner, tools: base });
    await heading();
    const list = screen.getByRole("navigation", { name: "Setup steps" });
    const current = within(list)
      .getAllByRole("listitem")
      .filter((li) => li.getAttribute("aria-current") === "step");
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveTextContent("Email");
    expect(within(list).getByText("Admin account").closest("li")).not.toHaveAttribute("aria-current");
  });

  it("offers the tunnel beside the free options with its price stated", async () => {
    renderPage(<p />, { routes, path: "/setup/reaching", ...withOwner, tools: base });
    expect(await screen.findByText(/Remote access costs \$8\/month/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("radio", { name: /The TurnPanel tunnel/ }));
    expect(
      await screen.findByText("Connect a TurnPanel account, then add remote access for $8/month."),
    ).toBeInTheDocument();
  });

  it("creates the first space with the chosen agents, then continues", async () => {
    let created = false;
    const installs: unknown[] = [];
    const { callTool } = renderPage(<p />, {
      routes,
      path: "/setup/first-space",
      ...withOwner,
      tools: {
        ...base,
        "machine.get": () => machine(true),
        "spaces.list": () => ({ items: created ? [marketing] : [] }),
        "spaces.create": () => {
          created = true;
          return marketing;
        },
        "harnesses.list": () => ({
          items: [
            { id: "pi", label: "Pi", installed: true },
            { id: "claude-code", label: "Claude Code", installed: installs.length > 0 },
          ],
        }),
        "harnesses.install": (input) => {
          installs.push(input);
          return { id: "claude-code", label: "Claude Code", installed: true, version: "1.0.0" };
        },
      },
    });
    await userEvent.click(await screen.findByRole("checkbox", { name: /Claude Code/ }));
    expect(screen.getByLabelText(/^Name your space/)).toHaveValue("Team");
    await userEvent.click(screen.getByRole("button", { name: "Create the space and install 1 agent" }));
    expect(await screen.findByRole("button", { name: "Continue" })).toBeInTheDocument();
    expect(callTool).toHaveBeenCalledWith(
      "spaces.create",
      expect.objectContaining({ name: "Team", runtime: "vm" }),
    );
    expect(installs).toEqual([{ harness: "claude-code" }]);
  });

  it("makes the first space a container, asking nothing, where the deployment closes the host (TurnPanel Cloud)", async () => {
    let asked: unknown;
    renderPage(<p />, {
      routes,
      path: "/setup/first-space",
      ...withOwner,
      tools: {
        ...base,
        "machine.get": () => ({
          ...machine(true),
          platform: "linux",
          arch: "x64",
          vms: {
            available: false,
            reason: "This machine is itself a virtual machine.",
            howToFix: null,
            gpu: false,
          },
          containers: { available: true, reason: null, howToFix: null, limits: true },
          managed: true,
          hostAccess: false,
        }),
        "spaces.create": (input) => {
          asked = input;
          return marketing;
        },
      },
    });
    const create = await screen.findByRole("button", { name: "Create the space" });
    await waitFor(() => expect(create).toBeEnabled());
    expect(screen.queryByRole("radiogroup", { name: "Where it runs" })).toBeNull();
    expect(screen.queryByRole("radio", { name: /^Computer/ })).toBeNull();
    expect(screen.queryByText(HOST_UNDERSTOOD)).toBeNull();
    await userEvent.click(create);
    await waitFor(() => expect(asked).toMatchObject({ name: "Team", runtime: "container" }));
    expect(asked).not.toHaveProperty("hostRisksAccepted");
  });

  it("makes the first space a local one, saying why, on a machine that can't run sandboxes", async () => {
    let asked: unknown;
    renderPage(<p />, {
      routes,
      path: "/setup/first-space",
      ...withOwner,
      tools: {
        ...base,
        "machine.get": () => ({
          ...machine(false),
          vms: {
            available: false,
            reason: "This is an Intel Mac. Space VMs need Apple silicon.",
            howToFix: null,
            gpu: false,
          },
        }),
        "spaces.create": (input) => {
          asked = input;
          return marketing;
        },
      },
    });
    const name = await screen.findByLabelText(/^Name your space/);
    await userEvent.clear(name);
    await userEvent.type(name, "Marketing");
    // No sandbox option is offered at all on a machine that can't make one (decided 2026-10-30).
    await screen.findByText(HOST_UNDERSTOOD);
    expect(screen.queryByRole("radio", { name: /In its own VM/ })).toBeNull();
    expect(screen.getAllByText("No sandbox")).toHaveLength(1);
    await waitFor(() => expect(screen.getByText(/A local space runs directly/)).toBeVisible());
    // Nothing to choose: there is no "where it runs" choice either.
    expect(screen.queryByRole("radiogroup", { name: "Where it runs" })).toBeNull();
    const create = screen.getByRole("button", { name: "Create the space" });
    expect(create).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox", { name: HOST_UNDERSTOOD }));
    await userEvent.click(create);
    await waitFor(() =>
      expect(asked).toMatchObject({ name: "Marketing", runtime: "host", hostRisksAccepted: true }),
    );
  });
});

describe("the import page", () => {
  const status = (state: string, error: string | null = null) => ({
    state,
    startedAt: null,
    finishedAt: null,
    error,
    steps: [
      { id: "survey", label: "Looking through v1", status: "done", done: 0, total: 0, message: null },
      {
        id: "people",
        label: "People",
        status: state === "failed" ? "failed" : "running",
        done: 2,
        total: 3,
        message: state === "failed" ? "people.json could not be read" : null,
      },
      { id: "spaces", label: "Spaces", status: "pending", done: 0, total: 0, message: null },
    ],
  });

  it("shows what would come over before it starts", async () => {
    renderPage(<p />, {
      routes,
      path: "/setup/import",
      ...withOwner,
      tools: { ...base, "import.detect": v1, "import.status": () => ({ ...status("idle"), steps: [] }) },
    });
    expect(await screen.findByText("Spaces")).toBeInTheDocument();
    expect(screen.getAllByText("5")).toHaveLength(2);
    expect(screen.getByText(/2.05 KB of v1 data will be read/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Skip the import" })).toBeInTheDocument();
  });

  it("shows live progress with each step's name and counts", async () => {
    renderPage(<p />, {
      routes,
      path: "/setup/import",
      ...withOwner,
      tools: { ...base, "import.detect": v1, "import.status": () => status("running") },
    });
    expect(await screen.findByText("Looking through v1")).toBeInTheDocument();
    expect(screen.getByText("2 of 3")).toBeInTheDocument();
    expect(screen.getByText("1 of 3 steps finished")).toBeInTheDocument();
    expect(screen.getByRole("meter", { name: "Import progress" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Importing" })).toBeDisabled();
  });

  it("shows the server's error and a retry that carries on", async () => {
    let started = 0;
    renderPage(<p />, {
      routes,
      path: "/setup/import",
      ...withOwner,
      tools: {
        ...base,
        "import.detect": v1,
        "import.status": () =>
          status("failed", "A v1 file changed while reading it. Close v1 and try again."),
        "import.start": () => {
          started += 1;
          return status("running");
        },
      },
    });
    expect(await screen.findByText(/A v1 file changed while reading it/)).toBeInTheDocument();
    expect(screen.getByText(/carries on from where it stopped/)).toBeInTheDocument();
    expect(screen.getByText("people.json could not be read")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(started).toBe(1);
  });

  it("sums up that TurnPanel 2 works differently, with the details closed until opened", async () => {
    renderPage(<p />, {
      routes,
      path: "/setup/import",
      ...withOwner,
      tools: {
        ...base,
        "import.detect": v1,
        "import.status": () => status("complete"),
        "import.report": () => ({
          generatedAt: "2026-10-25T12:00:00Z",
          complete: true,
          moved: { spaces: 5, conversations: 4 },
          attention: [
            {
              kind: "harness_sign_in",
              spaceId: null,
              spaceName: "Budget",
              title: "Sign in to codex in Budget",
              detail: "Each person signs in per space.",
            },
          ],
          skipped: [],
          notImported: [{ what: "Pinned apps", reason: "Apps live in each space now." }],
          needsPassword: [
            {
              personId: "usr_p",
              email: "priya@example.org",
              name: "Priya Shah",
              link: "http://localhost/password-link?token=abc",
            },
          ],
          invitations: [],
          verification: { ok: true, checks: [], v1Untouched: true },
          v1Folders: { paths: [], verifiedAt: null, offerDeleteAfter: null, deleted: false },
        }),
      },
    });
    expect(await screen.findByText("Everything that came over was checked against v1")).toBeInTheDocument();
    expect(screen.getByText("v1's files are unchanged.")).toBeInTheDocument();
    expect(screen.getByText("TurnPanel 2 works differently")).toBeInTheDocument();
    expect(screen.getByText(/TurnPanel v1 still works and its data is untouched/)).toBeInTheDocument();
    // The details wait closed, behind one line.
    const details = screen.getByText("Show the 1 detail to look at").closest("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    await userEvent.click(screen.getByText("Show the 1 detail to look at"));
    expect(details.open).toBe(true);
    expect(screen.getByText("Sign in to codex in Budget")).toBeInTheDocument();
    expect(screen.getByText(/password-link\?token=abc/)).toBeInTheDocument();
    expect(screen.getByText(/Pinned apps: Apps live in each space now/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeInTheDocument();
  });
});

describe("first-run onboarding on a new cloud computer (ticket #185)", () => {
  /** A TurnPanel Cloud computer: the owner was made with Sign in with TurnPanel, the deployment runs the rest. */
  function cloud(start: Record<string, "done" | "skipped"> = {}) {
    const state = {
      steps: { ...start } as Record<string, "done" | "skipped">,
      spaces: [] as (typeof marketing)[],
      signedIn: false,
      invited: [] as { email: string; role: string; spaces: unknown }[],
      defaults: [] as unknown[],
      finished: null as string | null,
    };
    const tools: Record<string, ToolHandler> = {
      ...base,
      "settings.get": () => ({
        ...settings(),
        name: "Acme Studio",
        titleBarColour: "default",
        logoUrl: null,
        managed: [
          { key: "public_url", source: "config" },
          { key: "mail_transport", source: "config" },
        ],
      }),
      "machine.get": () => ({
        ...machine(true),
        platform: "linux",
        vms: {
          available: false,
          reason: "This machine is itself a virtual machine.",
          howToFix: null,
          gpu: false,
        },
        containers: { available: true, reason: null, howToFix: null, limits: true },
        managed: true,
        hostAccess: false,
      }),
      "onboarding.get": () => ({
        steps: state.steps,
        finishedAt: state.finished,
        canSetUp: true,
        contact: { name: "Sam Rivera" },
      }),
      "onboarding.set": (input) => {
        const { step, status } = input as { step: string; status: "done" | "skipped" | null };
        if (status) state.steps[step] = status;
        else delete state.steps[step];
        if (step === "done" && status === "done") state.finished = "2026-11-17T09:00:00.000Z";
        return { steps: state.steps, finishedAt: state.finished, canSetUp: true, contact: null };
      },
      "spaces.list": () => ({ items: state.spaces }),
      "spaces.create": (input) => {
        const made = {
          ...marketing,
          id: "spc_team",
          name: (input as { name: string }).name,
          sandbox: "container",
        };
        state.spaces = [made as typeof marketing];
        return made;
      },
      "space.settings.set": (input) => {
        state.defaults.push(input);
        return {};
      },
      "space.settings.get": () => ({ defaultHarnessModel: null }),
      "harnesses.list": () => ({
        items: [
          { id: "pi", label: "Pi", installed: true, loginFlow: "none", logins: [] },
          {
            id: "claude-code",
            label: "Claude Code",
            installed: true,
            loginFlow: "oauth",
            logins: state.signedIn
              ? [{ personId: owner.id, state: "signed_in", accountLabel: "sam@example.test" }]
              : [],
          },
        ],
      }),
      "harnesses.models": () => ({
        harness: "claude-code",
        items: [],
        defaultModel: null,
        source: "harness",
        note: null,
      }),
      "github.account": () => ({ signedIn: false, unavailable: null }),
      "people.invites": () => ({
        items: state.invited.map((i, n) => ({
          id: `inv_${n}`,
          email: i.email,
          role: i.role,
          spaceCount: 1,
          invitedBy: "Sam Rivera",
          createdAt: "2026-11-17T09:00:00.000Z",
          expiresAt: "2026-11-24T09:00:00.000Z",
          expired: false,
        })),
      }),
      "people.invite": (input) => {
        state.invited.push(input as { email: string; role: string; spaces: unknown });
        return {
          inviteId: "inv",
          link: "https://acme.example.org/invite/abc",
          emailed: false,
          expiresAt: "x",
        };
      },
    };
    return { state, tools };
  }
  const cloudOwner = { getJson: () => ({ needsOwner: false, ownerMadeElsewhere: true, variant: "server" }) };

  it("walks the five steps, from the organization's name to the new space's composer", async () => {
    const c = cloud();
    const { router, callTool, queryClient } = renderPage(<p />, {
      routes,
      path: "/setup",
      ...cloudOwner,
      tools: c.tools,
    });
    // 1. Welcome: the organization's name, and the step count.
    expect(
      await screen.findByRole("heading", { level: 1, name: "Welcome to your TurnPanel" }),
    ).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/setup/welcome");
    expect(await screen.findByLabelText("Organization name")).toHaveValue("Acme Studio");
    expect(screen.getByText("Step 1 of 5: Welcome")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Get started" }));
    await waitFor(() => expect(c.state.steps.welcome).toBe("done"));

    // 2. The first space: a container, made with progress.
    expect(
      await screen.findByRole("heading", { level: 1, name: "Agents and the first space" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Step 2 of 5: First space")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/^Description/), "Our launch work");
    const create = screen.getByRole("button", { name: "Create the space" });
    await waitFor(() => expect(create).toBeEnabled());
    await userEvent.click(create);
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "spaces.create",
        expect.objectContaining({ runtime: "container" }),
      ),
    );
    expect(c.state.defaults).toContainEqual({ description: "Our launch work" });
    await userEvent.click(await screen.findByRole("button", { name: "Continue" }));

    // 3. Agents: Continue waits for a connected one, then the space gets a default.
    expect(await screen.findByRole("heading", { level: 1, name: "Connect your agents" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in to Claude Code" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    c.state.signedIn = true;
    await queryClient.invalidateQueries({ queryKey: ["tool", "harnesses.list"] });
    expect(await screen.findByText("Connected · sam@example.test")).toBeInTheDocument();
    await waitFor(() =>
      expect(c.state.defaults).toContainEqual({
        defaultHarnessModel: { harness: "claude-code", model: null },
      }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));

    // 4. The team: several addresses at once, a role each, joining the first space.
    expect(await screen.findByRole("heading", { level: 1, name: "Invite your team" })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/^Email addresses/), "priya@example.org, lee@example.org");
    await userEvent.click(screen.getByRole("button", { name: "Add to the list" }));
    await userEvent.click(screen.getByRole("button", { name: "Send 2 invitations" }));
    await waitFor(() => expect(c.state.invited).toHaveLength(2));
    expect(c.state.invited[0]).toMatchObject({
      email: "priya@example.org",
      role: "member",
      spaces: [{ spaceId: "spc_team", role: "member" }],
    });
    expect(await screen.findAllByRole("button", { name: "Copy link" })).toHaveLength(2);
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));

    // 5. Done: what was set up, then the first job with a suggested prompt.
    expect(
      await screen.findByRole("heading", { level: 1, name: "Your organization is ready" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Claude Code")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Start your first job" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/spaces/spc_team/jobs/new"));
    expect(new URLSearchParams(router.state.location.search).get("prompt")).toMatch(/what you can do here/);
    await waitFor(() => expect(c.state.finished).not.toBeNull());
  });

  it("checks the agents and the team on the last page instead of saying none are there yet", async () => {
    const c = cloud({ welcome: "done", "first-space": "done", harnesses: "done", invite: "done" });
    c.state.spaces = [{ ...marketing, id: "spc_team" }];
    c.state.signedIn = true;
    c.state.invited = [{ email: "priya@example.org", role: "member", spaces: [] }];
    const listHarnesses = c.tools["harnesses.list"] as ToolHandler;
    const listInvites = c.tools["people.invites"] as ToolHandler;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    c.tools["harnesses.list"] = async (...args) => {
      await held;
      return listHarnesses(...args);
    };
    c.tools["people.invites"] = async (...args) => {
      await held;
      return listInvites(...args);
    };
    renderPage(<p />, { routes, path: "/setup/done", ...cloudOwner, tools: c.tools });
    const summary = await screen.findByRole("list", { name: "What setup did" });
    expect(await within(summary).findAllByText("Checking")).toHaveLength(2);
    expect(within(summary).queryByText(/None connected yet/)).not.toBeInTheDocument();
    expect(within(summary).queryByText(/Nobody invited yet/)).not.toBeInTheDocument();
    release();
    expect(await within(summary).findByText(/Claude Code/)).toBeInTheDocument();
    expect(within(summary).getByText(/1 invitation waiting/)).toBeInTheDocument();
    expect(within(summary).queryByText("Checking")).not.toBeInTheDocument();
  });

  it("resumes at the page that was left, from the server's record, on any device", async () => {
    const c = cloud({ welcome: "done", "first-space": "done" });
    c.state.spaces = [{ ...marketing, id: "spc_team" }];
    const { router } = renderPage(<p />, { routes, path: "/setup", ...cloudOwner, tools: c.tools });
    expect(await screen.findByRole("heading", { level: 1, name: "Connect your agents" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/setup/harnesses");
  });

  it("can skip the space and the agents, saying what that costs, and finish later", async () => {
    const c = cloud({ welcome: "done" });
    renderPage(<p />, { routes, path: "/setup/first-space", ...cloudOwner, tools: c.tools });
    expect(await screen.findByText(/You can make one later with the \+ in the rail/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Skip for now" }));
    await waitFor(() => expect(c.state.steps["first-space"]).toBe("skipped"));
    expect(await screen.findByRole("heading", { level: 1, name: "Connect your agents" })).toBeInTheDocument();
    expect(screen.getByText(/Make your first space, then come back here/)).toBeInTheDocument();
    expect(screen.getByText(/Jobs need at least one connected agent/)).toBeInTheDocument();
  });
});
