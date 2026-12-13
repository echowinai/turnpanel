import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DirectorStatus } from "@turnpanel/api";
import { Outlet } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { renderPage, type ToolHandler } from "../testing/harness";
import { SettingsHub } from "../workspace/SettingsHub";
import { DirectorPage } from "./DirectorPage";

vi.mock("./lazy-job-view", () => ({
  lazyJobView: ({ jobId }: { jobId: string }) => <div>Director chat {jobId}</div>,
}));

const status = (over: Partial<DirectorStatus> = {}): DirectorStatus => ({
  available: true,
  enabled: true,
  setUp: true,
  name: "Director",
  state: "idle",
  spaceId: "spc_director",
  jobId: "job_director",
  harness: "claude-code",
  model: null,
  modelOptions: {},
  permissionMode: "ask",
  budget: { capUsd: null, spentUsd: 12.5, periodStart: "2026-12-01T00:00:00.000Z" },
  heartbeatMinutes: 60,
  answerAfterMinutes: 10,
  attention: 0,
  ...over,
});

const directorSpace = {
  id: "spc_director",
  name: "Director",
  kind: "director",
  role: "admin",
  icon: null,
  status: "running",
};
const harness = {
  id: "claude-code",
  label: "Claude Code",
  installed: true,
  capabilities: { anyModel: false },
  permissionModes: [
    { id: "ask", label: "Ask first", description: "Asks before shell commands and edits.", risk: "low" },
    { id: "always", label: "Always allow", description: "Never asks.", risk: "high" },
  ],
  permissionMode: "ask",
  logins: [],
  builtIn: false,
  health: { state: "ok" },
  loginFlow: "none",
  channel: "pinned",
  offersLatest: false,
  updateAvailable: false,
  version: "1.0.0",
};
const pi = { ...harness, id: "pi", label: "Pi", capabilities: { anyModel: true } };

function tools(current: { value: DirectorStatus }, calls: [string, unknown][] = []) {
  const answer = (name: string) => (input: unknown) => {
    calls.push([name, input]);
    return current.value;
  };
  return {
    "director.get": () => current.value,
    "director.enable": answer("director.enable"),
    "director.disable": answer("director.disable"),
    "director.pause": answer("director.pause"),
    "director.resume": answer("director.resume"),
    "director.reset": answer("director.reset"),
    "director.settings.set": answer("director.settings.set"),
    // As the server does: lists leave Director spaces out, and only `spaces.get` in that space answers it.
    "spaces.list": () => ({ items: [] }),
    "spaces.get": (_input: unknown, ctx: { space?: string }) => {
      if (ctx.space !== directorSpace.id) throw new Error("not_found");
      return directorSpace;
    },
    "director.work": () => ({ items: [] }),
    "voice.settings.get": () => ({
      settings: { geminiVoice: "Puck" },
      voices: { gemini: ["Puck", "Kore"] },
      effective: { agent: { available: true } },
    }),
    "voice.preview": (input: unknown) => {
      calls.push(["voice.preview", input]);
      return { pcm: "AQACAA==" };
    },
    "voice.settings.set": answer("voice.settings.set"),
    "harnesses.list": () => ({ items: [harness, pi] }),
    "harnesses.models": () => ({ items: [], defaultModel: null }),
    "models.list": () => ({ items: [] }),
    "activity.list": (input: unknown, ctx: { space?: string }) => {
      calls.push(["activity.list", { input, space: ctx.space }]);
      return {
        items: [
          {
            id: "aud_1",
            time: new Date().toISOString(),
            node: "nod_a",
            seq: 1,
            workspace: "wsp_a",
            actor: { type: "person", id: "usr_o", person: "usr_o", via: "director", job: "job_director" },
            action: "automation.created",
            category: "automation",
            outcome: "success",
            target: { type: "automation", id: "aut_1", name: "Nightly report" },
            summary: "Created the automation Nightly report",
          },
        ],
        next: null,
      };
    },
  };
}

const directorRoutes = [
  {
    element: <Outlet context={{ spaces: [] }} />,
    children: [{ path: "/director", element: <DirectorPage /> }],
  },
];

describe("the Director page", () => {
  it("links cumulative tokens to observability and separates the shared budget and provider limits", async () => {
    const current = {
      value: status({
        usage: { totalTokens: 12500, monthTokens: 600, partial: false },
        budget: { capUsd: 50, spentUsd: 12.5, periodStart: "2026-12-01T00:00:00.000Z" },
      }),
    };
    renderPage(<div />, {
      routes: directorRoutes,
      path: "/director",
      tools: {
        ...tools(current),
        "harnesses.usage": () => ({
          items: [
            {
              harness: "claude-code",
              label: "Claude Code",
              windows: [{ id: "week", label: "Weekly", usedPercent: 40, resetsAt: null }],
              stale: false,
            },
          ],
        }),
      },
    });
    expect(await screen.findByRole("link", { name: /13k tokens total.*600 this month/ })).toHaveAttribute(
      "href",
      "/usage?space=spc_director",
    );
    expect(await screen.findByText("Weekly 60% left")).toBeInTheDocument();
    expect(screen.getByText(/\$12.50 .*\$50.00 monthly/)).toBeInTheDocument();
  });
  it("explains Director when it is off and turns it on", async () => {
    const calls: [string, unknown][] = [];
    const current = { value: status({ enabled: false, state: "off" }) };
    const t = tools(current, calls);
    t["director.enable"] = (input) => {
      calls.push(["director.enable", input]);
      current.value = status();
      return current.value;
    };
    renderPage(<div />, { routes: directorRoutes, path: "/director", tools: t });
    await userEvent.click(await screen.findByRole("button", { name: "Turn on Director" }));
    expect(calls).toEqual([["director.enable", {}]]);
    expect(await screen.findByText("Director chat job_director")).toBeInTheDocument();
  });

  it("says why it isn't there when Director isn't available", async () => {
    const t = tools({ value: status({ available: false, unavailableReason: "not_admin", enabled: false }) });
    renderPage(<div />, { routes: directorRoutes, path: "/director", tools: t });
    expect(await screen.findByText("Director is for organization admins.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Turn on Director" })).toBeNull();
  });

  it("shows the chat of its job with the state chip and a link to settings", async () => {
    renderPage(<div />, {
      routes: directorRoutes,
      path: "/director",
      tools: tools({ value: status({ state: "running" }) }),
    });
    expect(await screen.findByText("Director chat job_director")).toBeInTheDocument();
    expect(screen.getByText("Running")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Director memory" })).toHaveAttribute(
      "href",
      "/spaces/spc_director/memory",
    );
    expect(screen.getByRole("link", { name: "Director settings" })).toHaveAttribute(
      "href",
      "/settings/director",
    );
  });

  it("saves a personal voice key and sends speech to the current Director only after consent", async () => {
    let saved = false;
    const t: Record<string, ToolHandler> = { ...tools({ value: status() }) };
    t["voice.settings.get"] = () => ({
      effective: {
        agent: saved ? { available: true } : { available: false, missingKey: true, reason: "No key" },
      },
    });
    t["secrets.set"] = () => {
      saved = true;
      return {};
    };
    const start = vi.fn(() => new Error("Offline"));
    t["voice.start"] = start;
    const { callTool } = renderPage(<div />, { routes: directorRoutes, path: "/director", tools: t });
    await userEvent.click(await screen.findByRole("button", { name: "Set up Gemini Live" }));
    await userEvent.type(screen.getByLabelText("Gemini API key"), "fictional-key");
    await userEvent.click(screen.getByRole("button", { name: "Save and talk" }));
    expect(callTool).toHaveBeenCalledWith(
      "secrets.set",
      {
        owner: "person",
        name: "voice.gemini",
        binding: { mode: "broker" },
        value: "fictional-key",
      },
      { space: "spc_director" },
    );
    const consent = await screen.findByRole("button", { name: "Allow the microphone" });
    expect(start).not.toHaveBeenCalled();
    await userEvent.click(consent);
    await waitFor(() =>
      expect(start).toHaveBeenCalledWith({ mode: "agent", jobId: "job_director" }, { space: "spc_director" }),
    );
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });

  it("opens Work on every wide visit and keeps narrow views separate across resizes", async () => {
    let resize = () => {};
    let width = 872;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private notify: () => void) {}
        observe(el: HTMLElement) {
          Object.defineProperty(el, "clientWidth", { configurable: true, get: () => width });
          resize = () => this.notify();
        }
        disconnect() {}
      },
    );
    try {
      const { router } = renderPage(<div />, {
        routes: [...directorRoutes, { path: "/elsewhere", element: <div>Another page</div> }],
        path: "/director",
        tools: tools({ value: status() }),
      });
      const button = await screen.findByRole("button", { name: "Work: 0 jobs" });
      const chat = await screen.findByText("Director chat job_director");
      const resizeTo = (next: number) => {
        width = next;
        act(resize);
      };
      resizeTo(872);
      expect(button).toHaveAttribute("aria-pressed", "true");
      expect(chat.closest("[inert]")).toBeNull();
      resizeTo(640);
      expect(button).toHaveAttribute("aria-pressed", "false");
      await userEvent.click(button);
      expect(chat.closest("[inert]")).not.toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Close work" }));
      resizeTo(872);
      expect(button).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByText("Director chat job_director")).toBe(chat);
      await userEvent.click(button);
      resizeTo(640);
      resizeTo(872);
      expect(button).toHaveAttribute("aria-pressed", "false");
      await act(async () => router.navigate("/elsewhere"));
      await act(async () => router.navigate("/director"));
      resizeTo(872);
      expect(await screen.findByRole("complementary", { name: "Director's work" })).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lists the jobs Director is running, what they wait on, and opens them", async () => {
    const t: Record<string, ToolHandler> = { ...tools({ value: status({ state: "running" }) }) };
    t["director.work"] = () => ({
      items: [
        {
          jobId: "job_release",
          spaceId: "spc_web",
          spaceName: "Website",
          title: "Release prep",
          status: "waiting",
          harness: "claude-code",
          createdAt: "2026-12-12T09:00:00.000Z",
          updatedAt: "2026-12-12T09:05:00.000Z",
          waiting: [{ jobId: "job_release", requestId: "q_1", kind: "question", text: "Which branch?" }],
          lastMessage: null,
        },
        {
          jobId: "job_live",
          spaceId: "spc_web",
          spaceName: "Website",
          title: "📦 Build preview",
          status: "running",
          harness: "pi",
          model: "Prism",
          background: false,
          createdAt: "2026-12-12T09:00:00.000Z",
          updatedAt: "2026-12-12T09:01:00.000Z",
          waiting: [],
          lastMessage: "Building assets.",
        },
        {
          jobId: "job_watch",
          spaceId: "spc_docs",
          spaceName: "Docs",
          title: "Watch the build",
          status: "idle",
          harness: "pi",
          model: null,
          background: true,
          createdAt: "2026-12-12T08:00:00.000Z",
          updatedAt: "2026-12-12T08:30:00.000Z",
          waiting: [],
          lastMessage: null,
        },
        {
          jobId: "job_notes",
          spaceId: "spc_docs",
          spaceName: "Docs",
          title: "Draft the notes",
          status: "idle",
          harness: "pi",
          createdAt: "2026-12-12T08:00:00.000Z",
          updatedAt: "2026-12-12T08:30:00.000Z",
          waiting: [],
          lastMessage: "The notes are in /work/notes.md.",
        },
      ],
    });
    renderPage(<div />, { routes: directorRoutes, path: "/director", tools: t });
    const button = await screen.findByRole("button", { name: "Work: 4 jobs, 1 waiting" });
    // Closed at first on a narrow screen; opened from the header.
    if (button.getAttribute("aria-pressed") !== "true") await userEvent.click(button);
    const panel = await screen.findByRole("complementary", { name: "Director's work" });
    expect(within(panel).getByRole("link", { name: /Release prep/ })).toHaveAttribute(
      "href",
      "/spaces/spc_web/jobs/job_release",
    );
    const active = within(panel).getByRole("region", { name: "In progress" });
    const done = within(panel).getByRole("region", { name: "Done" });
    expect(within(active).getByText("Build preview")).toBeInTheDocument();
    expect(within(active).getByText("Prism")).toBeInTheDocument();
    expect(within(active).getByText("Running")).toBeInTheDocument();
    expect(within(active).getByText("Waiting in background")).toBeInTheDocument();
    expect(within(active).getAllByTitle("Started by you")).toHaveLength(2);
    expect(within(done).getByText("Draft the notes")).toBeInTheDocument();
    expect(within(done).queryByText("Watch the build")).toBeNull();
    expect(within(panel).getByText("Which branch?")).toBeInTheDocument();
    expect(within(panel).getByText("The notes are in /work/notes.md.")).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole("button", { name: "Close work" }));
    expect(screen.queryByRole("complementary", { name: "Director's work" })).toBeNull();
  });

  it("starts over only after a confirmation", async () => {
    const calls: [string, unknown][] = [];
    renderPage(<div />, {
      routes: directorRoutes,
      path: "/director",
      tools: tools({ value: status() }, calls),
    });
    await userEvent.click(await screen.findByRole("button", { name: "Start over" }));
    expect(calls).toEqual([]);
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Start over" }));
    await waitFor(() => expect(calls).toEqual([["director.reset", {}]]));
  });

  it("changes the harness through director.settings.set", async () => {
    const calls: [string, unknown][] = [];
    renderPage(<div />, {
      routes: directorRoutes,
      path: "/director",
      tools: tools({ value: status() }, calls),
    });
    await userEvent.click(await screen.findByRole("combobox", { name: "Director harness" }));
    await userEvent.click(await screen.findByRole("option", { name: "Pi" }));
    await waitFor(() =>
      expect(calls).toEqual([
        ["director.settings.set", { harness: "pi", model: null, modelOptions: {}, permissionMode: null }],
      ]),
    );
  });

  it("says why it is paused and resumes", async () => {
    const calls: [string, unknown][] = [];
    const t = tools({ value: status({ state: "paused", pausedReason: "person" }) }, calls);
    renderPage(<div />, { routes: directorRoutes, path: "/director", tools: t });
    expect(await screen.findByText(/You paused Director/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(calls).toEqual([["director.resume", {}]]);
  });

  it("calls an exhausted budget over budget, and offers the budget setting", async () => {
    renderPage(<div />, {
      routes: directorRoutes,
      path: "/director",
      tools: tools({ value: status({ state: "paused", pausedReason: "budget" }) }),
    });
    expect(await screen.findByText("Over budget")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Change the budget" })).toHaveAttribute(
      "href",
      "/settings/director",
    );
  });

  it("gives a Director that lost access no Resume", async () => {
    renderPage(<div />, {
      routes: directorRoutes,
      path: "/director",
      tools: tools({ value: status({ state: "paused", pausedReason: "lost_access" }) }),
    });
    expect(await screen.findByText(/no longer have access/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
  });
});

describe("Director's setup", () => {
  /** A server that keeps what setup saves, as the real one does. */
  function server() {
    const calls: [string, unknown][] = [];
    const current = {
      value: status({ enabled: false, setUp: false, state: "off", spaceId: undefined, jobId: undefined }),
    };
    const t: Record<string, ToolHandler> = { ...tools(current, calls) };
    t["director.prepare"] = () => {
      calls.push(["director.prepare", {}]);
      current.value = { ...current.value, spaceId: "spc_director" };
      return current.value;
    };
    t["director.settings.set"] = (raw) => {
      const input = raw as Partial<DirectorStatus> & { budgetUsdMonth?: number | null };
      calls.push(["director.settings.set", input]);
      const { budgetUsdMonth, ...rest } = input;
      current.value = {
        ...current.value,
        ...rest,
        ...(budgetUsdMonth !== undefined
          ? { budget: { ...current.value.budget, capUsd: budgetUsdMonth } }
          : {}),
      };
      return current.value;
    };
    t["director.enable"] = () => {
      calls.push(["director.enable", {}]);
      current.value = {
        ...current.value,
        enabled: true,
        setUp: true,
        spaceId: "spc_director",
        jobId: "job_director",
      };
      return current.value;
    };
    return { calls, current, t };
  }

  it("walks through harnesses, permissions and waking, then turns Director on", async () => {
    const { calls, t } = server();
    renderPage(<div />, { routes: directorRoutes, path: "/director", tools: t });
    expect(await screen.findByRole("heading", { name: "Meet Director" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Set up Director" }));

    expect(await screen.findByRole("heading", { name: "What should it be called?" })).toBeInTheDocument();
    const name = screen.getByRole("textbox", { name: "Director's name" });
    await userEvent.clear(name);
    await userEvent.type(name, "Atlas");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(calls).toContainEqual(["director.settings.set", { name: "Atlas" }]));

    expect(await screen.findByRole("heading", { name: "Install harnesses" })).toBeInTheDocument();
    expect(screen.getByText("Claude Code")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));

    expect(await screen.findByRole("heading", { name: "Choose its harness and model" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));

    expect(await screen.findByRole("heading", { name: "How much should Director ask?" })).toBeInTheDocument();
    // Always allow asks first, as everywhere else.
    await userEvent.click(screen.getByRole("option", { name: /Always allow/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Use this mode" }));
    await waitFor(() =>
      expect(calls).toContainEqual(["director.settings.set", { permissionMode: "always" }]),
    );
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));

    expect(await screen.findByRole("heading", { name: "How often should it check in?" })).toBeInTheDocument();
    await userEvent.type(screen.getByRole("spinbutton", { name: "Monthly budget in dollars" }), "50");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls).toContainEqual(["director.settings.set", { budgetUsdMonth: 50 }]));
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));

    expect(await screen.findByRole("heading", { name: "Turn on Director" })).toBeInTheDocument();
    expect(screen.getByText("Always allow")).toBeInTheDocument();
    expect(screen.getByText("Atlas")).toBeInTheDocument();
    expect(screen.getByText("$50")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Turn on Director" }));
    expect(await screen.findByText("Director chat job_director")).toBeInTheDocument();
    expect(
      calls.filter(([n]) => n === "director.prepare" || n === "director.enable").map(([n]) => n),
    ).toEqual(["director.prepare", "director.enable"]);
  });

  it("can skip setup and turn on with the defaults", async () => {
    const { calls, t } = server();
    renderPage(<div />, { routes: directorRoutes, path: "/director", tools: t });
    await userEvent.click(await screen.findByRole("button", { name: "Use the defaults" }));
    expect(await screen.findByText("Director chat job_director")).toBeInTheDocument();
    expect(calls.map(([n]) => n)).toEqual(["director.enable"]);
  });

  it("is offered from Settings until Director has been set up", async () => {
    renderPage(<div />, {
      routes: [
        {
          element: <Outlet context={{ spaces: [] }} />,
          children: [{ path: "/settings/:section", element: <SettingsHub /> }],
        },
      ],
      path: "/settings/director",
      me: { id: "usr_o", role: "owner" },
      tools: server().t,
    });
    expect(await screen.findByRole("link", { name: "Set up Director" })).toHaveAttribute("href", "/director");
    expect(screen.queryByRole("switch", { name: "Director" })).toBeNull();
  });
});

describe("running setup again", () => {
  it("is offered in Settings and opens setup on the Director page, with Director still on", async () => {
    const calls: [string, unknown][] = [];
    const current = { value: status() };
    const t: Record<string, ToolHandler> = { ...tools(current, calls) };
    t["director.setup.restart"] = () => {
      calls.push(["director.setup.restart", {}]);
      current.value = { ...current.value, setUp: false };
      return current.value;
    };
    t["director.prepare"] = () => current.value;
    t["director.enable"] = () => {
      calls.push(["director.enable", {}]);
      current.value = { ...current.value, setUp: true };
      return current.value;
    };
    renderPage(<div />, {
      routes: [
        {
          element: <Outlet context={{ spaces: [] }} />,
          children: [
            { path: "/settings/:section", element: <SettingsHub /> },
            { path: "/director", element: <DirectorPage /> },
          ],
        },
      ],
      path: "/settings/director",
      me: { id: "usr_o", role: "owner" },
      tools: t,
    });
    await userEvent.click(await screen.findByRole("button", { name: "Run setup again" }));
    expect(await screen.findByRole("heading", { name: "Set up Director again" })).toBeInTheDocument();
    expect(calls).toContainEqual(["director.setup.restart", {}]);
    await userEvent.click(screen.getByRole("button", { name: "Keep my settings" }));
    expect(await screen.findByText("Director chat job_director")).toBeInTheDocument();
  });
});

describe("Settings, Director", () => {
  const routes = [
    {
      element: <Outlet context={{ spaces: [] }} />,
      children: [{ path: "/settings/:section", element: <SettingsHub /> }],
    },
  ];
  const open = (
    current: { value: DirectorStatus },
    calls: [string, unknown][] = [],
    role: "owner" | "member" = "owner",
  ) =>
    renderPage(<div />, {
      routes,
      path: "/settings/director",
      me: { id: "usr_o", role },
      tools: tools(current, calls),
    });

  it("previews a voice through the speaker and saves only on request", async () => {
    const close = vi.fn(async () => {});
    const start = vi.fn();
    vi.stubGlobal(
      "AudioContext",
      class {
        currentTime = 0;
        close = close;
        createBuffer() {
          return { getChannelData: () => new Float32Array(2) };
        }
        createBufferSource() {
          return { connect: vi.fn(), start };
        }
      },
    );
    try {
      const calls: [string, unknown][] = [];
      open({ value: status() }, calls);
      await userEvent.click(await screen.findByRole("button", { name: "Preview" }));
      await screen.findByRole("button", { name: "Stop preview" });
      await userEvent.click(await screen.findByRole("combobox", { name: "Gemini voice" }));
      await userEvent.click(await screen.findByRole("option", { name: "Kore" }));
      expect(close).toHaveBeenCalledOnce();
      await userEvent.click(screen.getByRole("button", { name: "Preview" }));
      await userEvent.click(await screen.findByRole("button", { name: "Stop preview" }));
      expect(start).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalledTimes(2);
      expect(calls).toContainEqual(["voice.preview", { geminiVoice: "Kore" }]);
      expect(calls.some(([name]) => name === "voice.settings.set")).toBe(false);
      await userEvent.click(screen.getByRole("button", { name: "Save voice" }));
      await waitFor(() =>
        expect(calls).toContainEqual([
          "voice.settings.set",
          { spaceId: "spc_director", settings: { geminiVoice: "Kore" } },
        ]),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("is in the You group for someone with a Director, and absent otherwise", async () => {
    open({ value: status() });
    const nav = await screen.findByRole("navigation", { name: "Settings sections" });
    expect(await within(nav).findByRole("link", { name: /Director/ })).toBeInTheDocument();
  });

  it("is left out when Director isn't available", async () => {
    open({ value: status({ available: false, unavailableReason: "not_admin" }) }, [], "member");
    const nav = await screen.findByRole("navigation", { name: "Settings sections" });
    expect(within(nav).queryByRole("link", { name: /Director/ })).toBeNull();
  });

  it("sends the budget, heartbeat and answer-after settings", async () => {
    const calls: [string, unknown][] = [];
    open({ value: status() }, calls);
    expect(await screen.findByText(/Spent this month: \$12\.50/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Monthly budget in dollars"), "200");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls).toContainEqual(["director.settings.set", { budgetUsdMonth: 200 }]));

    await userEvent.click(screen.getByRole("combobox", { name: "Heartbeat" }));
    await userEvent.click(await screen.findByRole("option", { name: "Off" }));
    await waitFor(() => expect(calls).toContainEqual(["director.settings.set", { heartbeatMinutes: null }]));

    await userEvent.click(screen.getByRole("combobox", { name: "Answer my own jobs' requests after" }));
    await userEvent.click(await screen.findByRole("option", { name: "Never" }));
    await waitFor(() =>
      expect(calls).toContainEqual(["director.settings.set", { answerAfterMinutes: null }]),
    );
  });

  it("changes the permission mode and links to the harness install in the Director space", async () => {
    const calls: [string, unknown][] = [];
    open({ value: status() }, calls);
    await userEvent.click(await screen.findByRole("combobox", { name: "Permission mode" }));
    await userEvent.click(await screen.findByRole("option", { name: /Always allow/ }));
    await waitFor(() =>
      expect(calls).toContainEqual(["director.settings.set", { permissionMode: "always" }]),
    );
    expect(screen.getByRole("link", { name: "Manage harnesses" })).toHaveAttribute(
      "href",
      "/spaces/spc_director/settings/tools",
    );
  });

  it("lists what Director did, through its own space", async () => {
    const calls: [string, unknown][] = [];
    open({ value: status() }, calls);
    expect(await screen.findByText("Created the automation Nightly report")).toBeInTheDocument();
    expect(calls).toContainEqual([
      "activity.list",
      { input: { personal: true, via: "director", limit: 20 }, space: "spc_director" },
    ]);
  });

  it("turns Director off and pauses it", async () => {
    const calls: [string, unknown][] = [];
    open({ value: status() }, calls);
    await userEvent.click(await screen.findByRole("button", { name: "Pause" }));
    expect(calls).toContainEqual(["director.pause", {}]);
    await userEvent.click(screen.getByRole("switch", { name: "Director" }));
    expect(calls).toContainEqual(["director.disable", {}]);
  });
});
