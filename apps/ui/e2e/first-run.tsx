/**
 * Review fixture for ticket #185: the real setup wizard, `/` and a space page on a brand-new TurnPanel Cloud computer,
 * over a fake server kept in localStorage (so a reload is a person coming back). The base image isn't cached: it
 * downloads by itself from the moment the fixture opens, reported on `workspace:image`, and a space made before it is
 * here waits with progress and starts by itself. `?fresh` starts a new computer; `?theme=dark` shows it dark.
 */
import "../src/index.css";
import "../src/sidebar/sidebar.css";
import "@fontsource/bricolage-grotesque/600.css";
import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import { QueryClientProvider } from "@tanstack/react-query";
import { ApiError, type Space } from "@turnpanel/api";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, Outlet, RouterProvider, useLocation, useParams } from "react-router";
import type { ApiClient } from "../src/api/client";
import { ApiProvider, createQueryClient, StreamProvider, useTool } from "../src/api/hooks";
import type { StreamClient } from "../src/api/stream";
import { TipProvider } from "../src/design/tip";
import { MotionProvider } from "../src/motion";
import { DonePage, FirstSpacePage, HarnessesPage, InvitePage, WelcomePage } from "../src/setup/pages";
import { SetupLayout } from "../src/setup/SetupLayout";
import { Home } from "../src/shell/Shell";
import { PreparingBanner } from "../src/spaces/PreparingBanner";
import { makeSpace, owner } from "../src/testing/fixtures";

const params = new URLSearchParams(window.location.search);
if (params.get("theme") === "dark" || params.get("theme") === "light")
  document.documentElement.dataset.theme = params.get("theme") as string;

const KEY = "fixture.first-run";
const TOTAL = 325 * 1024 * 1024;
interface State {
  steps: Record<string, "done" | "skipped">;
  finishedAt: string | null;
  name: string;
  spaces: Space[];
  signedIn: boolean;
  invites: { email: string; role: string }[];
  received: number;
  defaults: unknown;
}
const fresh = (): State => ({
  steps: {},
  finishedAt: null,
  name: "Acme Studio",
  spaces: [],
  signedIn: false,
  invites: [],
  received: 0,
  defaults: null,
});
if (params.has("fresh")) {
  window.localStorage.clear();
  window.sessionStorage.clear();
}
const state: State = { ...fresh(), ...JSON.parse(window.localStorage.getItem(KEY) ?? "{}") };
const save = () => window.localStorage.setItem(KEY, JSON.stringify(state));
save();

// ---- the stream: only `workspace:image` matters here --------------------------------------------------
const listeners = new Map<string, Set<(e: unknown) => void>>();
const stream = {
  subscribe: (topic: string, _after: unknown, cb: (e: unknown) => void) => {
    const set = listeners.get(topic) ?? new Set();
    set.add(cb);
    listeners.set(topic, set);
    return () => set.delete(cb);
  },
  publish: (topic: string, event: unknown) => {
    for (const cb of listeners.get(topic) ?? []) cb(event);
  },
  close: () => {},
  currentStatus: () => "open",
  onStatusChange: () => () => {},
  reconnect: () => {},
} as unknown as StreamClient & { publish(topic: string, e: unknown): void };

const download = () =>
  state.received >= TOTAL
    ? { state: "done", version: "base-2026.11.1", receivedBytes: TOTAL, totalBytes: TOTAL, error: null }
    : {
        state: "downloading",
        version: "base-2026.11.1",
        receivedBytes: state.received,
        totalBytes: TOTAL,
        error: null,
      };

// The computer downloads its base image by itself from first start, about 1% every 300 ms.
const timer = setInterval(() => {
  if (state.received >= TOTAL) return clearInterval(timer);
  state.received = Math.min(TOTAL, state.received + TOTAL / 100);
  if (state.received >= TOTAL)
    state.spaces = state.spaces.map((s) => ({ ...s, waitingForImage: false, status: "running" }));
  save();
  stream.publish("workspace:image", download());
}, 300);

const harnessRow = (id: string, label: string, signedIn: boolean) => ({
  id,
  label,
  adapter: id,
  builtIn: id === "pi",
  installed: true,
  version: "1.0.0",
  pinnedVersion: "1.0.0",
  updateAvailable: false,
  health: "ok",
  installedAt: null,
  installedBy: null,
  loginFlow: id === "pi" ? "none" : "oauth",
  accountScope: "person",
  permissionModes: [],
  permissionMode: "default",
  capabilities: {},
  logins: signedIn ? [{ personId: owner.id, state: "signed_in", accountLabel: "ada@example.org" }] : [],
});

const tools: Record<string, (input: never, ctx: { space?: string }) => unknown> = {
  "people.me": () => ({
    person: { ...owner, name: "Ada Example", email: "ada@example.org" },
    caller: "session",
  }),
  "onboarding.get": () => ({
    steps: state.steps,
    finishedAt: state.finishedAt,
    canSetUp: true,
    contact: { name: "Ada Example" },
  }),
  "onboarding.set": (input: { step: string; status: "done" | "skipped" | null }) => {
    if (input.status) state.steps[input.step] = input.status;
    else delete state.steps[input.step];
    if (input.step === "done" && input.status === "done") state.finishedAt = new Date().toISOString();
    save();
    return tools["onboarding.get"]?.({} as never, {});
  },
  "settings.get": () => ({
    name: state.name,
    titleBarColour: "default",
    logoUrl: null,
    publicUrl: "https://acme.example.org",
    variant: "server",
    email: { configured: true },
    https: { mode: "acme" },
    managed: [
      { key: "public_url", source: "deployment" },
      { key: "mail_transport", source: "deployment" },
    ],
  }),
  "settings.set": (input: { name?: string }) => {
    if (input.name) state.name = input.name;
    save();
    return tools["settings.get"]?.({} as never, {});
  },
  "machine.get": () => ({
    platform: "linux",
    arch: "arm64",
    variant: "server",
    managed: true,
    hostAccess: false,
    vms: {
      available: false,
      reason: "This machine is itself a virtual machine.",
      howToFix: null,
      gpu: false,
    },
    containers: { available: true, reason: null, howToFix: null, limits: true },
    memory: { totalMiB: 16384, freeMiB: 12000 },
    cpus: 4,
    baseImage: {
      current: state.received >= TOTAL ? "base-2026.11.1" : null,
      kept: [],
      available: null,
      downloadUnavailable: null,
      download: download(),
    },
  }),
  "baseImage.download": () => download(),
  "spaces.list": () => ({ items: state.spaces }),
  "spaces.get": (_i, ctx) => state.spaces.find((s) => s.id === ctx.space),
  "spaces.create": (input: { name: string; icon?: string }) => {
    const ready = state.received >= TOTAL;
    const made = makeSpace({
      id: "spc_team",
      name: input.name,
      icon: input.icon ?? null,
      sandbox: "container",
      status: ready ? "running" : "stopped",
      ...(ready ? {} : { waitingForImage: true }),
    });
    state.spaces = [made];
    save();
    return made;
  },
  "space.settings.get": () => ({ description: null, defaultHarnessModel: state.defaults }),
  "space.settings.set": (input: { defaultHarnessModel?: unknown }) => {
    if (input.defaultHarnessModel !== undefined) state.defaults = input.defaultHarnessModel;
    save();
    return tools["space.settings.get"]?.({} as never, {});
  },
  "harnesses.list": () => ({
    items: [
      harnessRow("pi", "Pi", false),
      harnessRow("claude-code", "Claude Code", state.signedIn),
      { ...harnessRow("codex", "Codex", false), installed: false },
    ],
  }),
  "harnesses.models": () => ({
    harness: "claude-code",
    items: [
      { id: "default", label: "Default", options: [] },
      { id: "opus", label: "Opus 5.5", options: [] },
    ],
    defaultModel: "default",
    source: "harness",
    note: null,
  }),
  "harnesses.install": () => harnessRow("codex", "Codex", false),
  "models.list": () => ({ items: [], hostedModels: { available: false, reason: "not_connected" } }),
  "github.account": () => ({
    signedIn: false,
    scopes: null,
    expiresAt: null,
    availableInJob: false,
    warnings: [],
    login: null,
    name: null,
    signedInAt: null,
    unavailable: null,
  }),
  "people.list": () => ({ items: [{ id: owner.id }] }),
  "people.invites": () => ({
    items: state.invites.map((i, n) => ({
      id: `inv_${n}`,
      email: i.email,
      role: i.role,
      spaceCount: 1,
      invitedBy: "Ada Example",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      expired: false,
    })),
  }),
  "people.invite": (input: { email: string; role: string }) => {
    state.invites.push({ email: input.email, role: input.role });
    save();
    return {
      inviteId: `inv_${state.invites.length}`,
      link: `https://acme.example.org/invite/${state.invites.length}a7c`,
      emailed: false,
      expiresAt: new Date().toISOString(),
    };
  },
  "import.detect": () => ({ found: false, alreadyImported: false }),
  "preferences.get": () => ({ expandEdits: false, prefillSuggestions: true, walkthroughVersion: 1 }),
  "preferences.set": () => ({ expandEdits: false, prefillSuggestions: true, walkthroughVersion: 1 }),
  "jobs.list": () => ({ items: [] }),
  "apps.list": () => ({ items: [] }),
  "account.get": () => ({ connected: false }),
};

const client = {
  getJson: async (path: string) => {
    if (path === "/api/v1/setup") return { needsOwner: false, ownerMadeElsewhere: true, variant: "server" };
    throw new ApiError("not_found", `${path} is not part of this fixture`);
  },
  postJson: async () => ({}),
  callTool: async (name: string, input: never, ctx: { space?: string } = {}) => {
    const tool = tools[name];
    if (!tool) throw new ApiError("not_found", `${name} is not part of this fixture`);
    return tool(input, ctx);
  },
} as unknown as ApiClient;

const queryClient = createQueryClient(() => {});
queryClient.setDefaultOptions({ queries: { retry: false } });
/** For the review script: the person signs in to Claude Code in its own dialog. */
Object.assign(window, {
  fixture: {
    signIn: () => {
      state.signedIn = true;
      save();
      void queryClient.invalidateQueries({ queryKey: ["tool", "harnesses.list"] });
    },
  },
});

/** The new space as its owner arrives at it: preparing while the image downloads, then running. */
function SpacePage() {
  const { id } = useParams();
  const { search } = useLocation();
  const spaces = useTool("spaces.list", {});
  const space = spaces.data?.items.find((s) => s.id === id);
  if (!space) return null;
  return (
    <main className="m-2 rounded-lg bg-sheet text-ink">
      <PreparingBanner space={space} />
      <div className="flex flex-col gap-3 p-6">
        <h1 className="font-display text-h2 font-semibold">
          {space.icon} {space.name}
        </h1>
        <p role="status" className="text-ui text-ink-muted">
          {space.waitingForImage ? "Waiting for the space environment" : "Space running"}
        </p>
        <label className="flex flex-col gap-1 text-ui text-ink-muted">
          New job
          <textarea
            readOnly
            className="h-28 rounded-md border border-line bg-well p-3 text-body text-ink"
            value={new URLSearchParams(search).get("prompt") ?? ""}
          />
        </label>
      </div>
    </main>
  );
}

function Shell() {
  const spaces = useTool("spaces.list", {});
  if (spaces.isPending) return null;
  return (
    <div className="fixed inset-0 flex flex-col overflow-auto bg-frame text-ink">
      <Outlet context={{ spaces: spaces.data?.items ?? [] }} />
    </div>
  );
}

const router = createMemoryRouter(
  [
    {
      path: "/setup",
      element: <SetupLayout />,
      children: [
        { path: "welcome", element: <WelcomePage /> },
        { path: "first-space", element: <FirstSpacePage /> },
        { path: "harnesses", element: <HarnessesPage /> },
        { path: "invite", element: <InvitePage /> },
        { path: "done", element: <DonePage /> },
      ],
    },
    {
      element: <Shell />,
      children: [
        { path: "/", element: <Home /> },
        { path: "/spaces/:id/*", element: <SpacePage /> },
      ],
    },
  ],
  { initialEntries: ["/"] },
);
Object.assign(window, { fixtureRouter: router });

const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
  <MotionProvider>
    <ApiProvider client={client}>
      <QueryClientProvider client={queryClient}>
        <StreamProvider client={stream}>
          <TipProvider>
            <RouterProvider router={router} />
          </TipProvider>
        </StreamProvider>
      </QueryClientProvider>
    </ApiProvider>
  </MotionProvider>,
);
