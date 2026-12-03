import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError, type AppOpen, type SpaceAppsEvent } from "@turnpanel/api";
import type { HostToApp, Init } from "@turnpanel/app-sdk/protocol";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider, StreamProvider } from "../api/hooks";
import type { StreamClient } from "../api/stream";
import { RELAYED_WHEEL_EVENT } from "../recents/page-nav";
import type { EdgeSwipeSides } from "../shell/edge-swipe";
import {
  APP_LOAD_TIMEOUT_MS,
  APP_LOADER_DELAY_MS,
  AppFrame,
  type AppFrameProps,
  STALE_RELOAD_GUARD_MS,
  TYPING_PAUSE_MS,
} from "./AppFrame";
import { AppVisibility, reloadApp } from "./warm";

// The drawers' side of a relayed swipe: what AppFrame forwards, and the edges it is told are live.
const swipe = vi.hoisted(() => ({
  forwarded: [] as [string, number, number][],
  sides: null as ((sides: EdgeSwipeSides) => void) | null,
}));
vi.mock("../shell/edge-swipe", () => ({
  forwardEdgeSwipe: (phase: string, x: number, y: number) => swipe.forwarded.push([phase, x, y]),
  watchEdgeSwipeSides: (listener: (sides: EdgeSwipeSides) => void) => {
    swipe.sides = listener;
    listener({ left: true, right: false });
    return () => {
      swipe.sides = null;
    };
  },
}));

// The job's chat itself is the job page's (tested there); here it only says which job and how.
vi.mock("./EmbeddedJobChat", () => ({
  EmbeddedJobChat: (p: { spaceId: string; jobId: string; readOnly: boolean; compact: boolean }) => (
    <div
      data-testid="job-chat"
      data-space={p.spaceId}
      data-job={p.jobId}
      data-read-only={String(p.readOnly)}
      data-compact={String(p.compact)}
    />
  ),
}));

const APP = "app_01jtestaaaaaaaaaaaaaaaaaaa";
const SPACE = "spc_alpha";
const SAM = "usr_sam";

const opened: AppOpen = {
  token: "tp_app_token-one",
  openId: "open1",
  expiresAt: Date.now() + 12 * 3600_000,
  app: { id: APP, name: "Reading list", version: "1.0.0", views: [{ id: "main", title: "Reading list" }] },
  capabilities: ["storage"],
  topics: ["db.changed", "storage.changed"],
  contentUrl: `/app-content/${SPACE}/${APP}/abcdef0123456789`,
  context: { appId: APP, person: { displayName: "Sam Rivera" }, sdkVersion: "1" },
};

function fakeApi(handler: (path: string, body: unknown) => unknown = () => ({}), session = opened) {
  const postJson = vi.fn(async (path: string, body: unknown) => {
    if (path.endsWith("/session")) return session;
    return handler(path, body);
  });
  return { client: { postJson, getJson: vi.fn(), callTool: vi.fn() } as unknown as ApiClient, postJson };
}

/** Plays the part of the app inside the iframe: says hello, and gets the channel the host sends back. */
async function connect(
  container: HTMLElement,
  hello: Record<string, unknown> = { type: "tp:hello", version: 1 },
) {
  const iframe = await waitFor(() => {
    const el = container.querySelector("iframe");
    if (!el) throw new Error("no iframe yet");
    return el;
  });
  const win = iframe.contentWindow as Window;
  const sent = vi.spyOn(win, "postMessage");
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", { data: hello, source: win }));
  });
  return { iframe, win, sent };
}

function initCall(sent: ReturnType<typeof vi.spyOn>) {
  const calls = sent.mock.calls as unknown as [{ type?: string }?, ...unknown[]][];
  return calls.find(([message]) => message?.type === "tp:init");
}

function appSide(sent: ReturnType<typeof vi.spyOn>) {
  const call = initCall(sent);
  if (!call) throw Error("The host did not initialize the app");
  const [init, , transfer] = call as unknown as [Init, string, MessagePort[]];
  const port = transfer[0] as MessagePort;
  const received: HostToApp[] = [];
  port.onmessage = (e: MessageEvent<HostToApp>) => received.push(e.data);
  return { init, port, received };
}

const settled = () => new Promise((r) => setTimeout(r, 20));

function setup(
  props: Partial<AppFrameProps> = {},
  handler?: (path: string, body: unknown) => unknown,
  session = opened,
) {
  const api = fakeApi(handler, session);
  const view = render(
    <ApiProvider client={api.client}>
      <AppFrame spaceId={SPACE} appId={APP} personId={SAM} mount="page" theme="light" {...props} />
    </ApiProvider>,
  );
  return { ...api, ...view };
}

const loading = () => screen.queryByRole("status");

describe("opening an app never shows a blank frame", () => {
  it.each(["page", "sidebar", "inline"] as const)(
    "shows manifest branding on the %s mount and fades it after the first render",
    async (mount) => {
      const iconUrl = `/app-icon/${SPACE}/${APP}?v=1`;
      const { container } = setup({ mount }, undefined, {
        ...opened,
        app: { ...opened.app, iconUrl },
      });
      const { iframe, sent } = await connect(container, { type: "tp:hello", version: 1, ready: true });
      await act(async () => iframe.dispatchEvent(new Event("load")));
      const loader = await screen.findByRole("status");
      expect(loader).toHaveTextContent("Opening Reading list");
      expect(loader.querySelector("img")).toHaveAttribute("src", iconUrl);
      expect(iframe).toHaveAttribute("inert");
      expect(iframe).toHaveClass("opacity-0");
      const app = appSide(sent);
      app.port.postMessage({ type: "ready" });
      await waitFor(() => expect(loading()).toBeNull());
      expect(loader).toHaveClass("opacity-0", "motion-safe:transition-opacity");
      expect(iframe).not.toHaveAttribute("inert");
      expect(iframe).not.toHaveClass("opacity-0");
    },
  );

  it("shows a fast legacy page without flashing the loader", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { container } = setup();
      await act(async () => {});
      const iframe = container.querySelector("iframe");
      if (!iframe?.contentWindow) throw new Error("No app frame");
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { type: "tp:hello", version: 1 },
            source: iframe.contentWindow,
          }),
        );
        iframe.dispatchEvent(new Event("load"));
      });
      expect(iframe).not.toHaveClass("opacity-0");
      act(() => vi.advanceTimersByTime(APP_LOADER_DELAY_MS));
      expect(loading()).toBeNull();
      expect(container.querySelector("[role=status]")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the session name for an app without an icon", async () => {
    const { container } = setup({ mount: "inline", theme: "dark" });
    await connect(container, { type: "tp:hello", version: 1, ready: true });
    const loader = await screen.findByRole("status");
    expect(loader).toHaveTextContent("Reading list");
    expect(loader.querySelector('[data-app-icon="letter"]')).toHaveTextContent("R");
  });

  it("says so with a retry when the app takes too long, and opens it again on retry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { container, postJson } = setup();
      await act(async () => {
        await Promise.resolve();
      });
      expect(container.querySelector("iframe")).not.toBeNull();
      act(() => vi.advanceTimersByTime(APP_LOAD_TIMEOUT_MS - 1));
      expect(screen.queryByRole("alert")).toBeNull();
      act(() => vi.advanceTimersByTime(1));
      expect(screen.getByRole("alert")).toHaveTextContent("This app is taking too long to open.");
      const sessions = () => postJson.mock.calls.filter(([path]) => String(path).endsWith("/session")).length;
      expect(sessions()).toBe(1);
      await act(async () => {
        screen.getByRole("button", { name: "Try again" }).click();
        await Promise.resolve();
      });
      expect(sessions()).toBe(2);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(loading()).toBeNull();
      act(() => vi.advanceTimersByTime(APP_LOADER_DELAY_MS));
      expect(loading()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a refused session", async () => {
    const { client, postJson } = fakeApi();
    postJson.mockRejectedValueOnce(new ApiError("unavailable", "The app is offline."));
    const { container } = render(
      <ApiProvider client={client}>
        <AppFrame spaceId={SPACE} appId={APP} personId={SAM} mount="sidebar" theme="dark" />
      </ApiProvider>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("The app is offline.");
    await act(async () => screen.getByRole("button", { name: "Try again" }).click());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(container.querySelector("iframe")).toBeInTheDocument();
  });

  it("uses known branding while the session is pending, then times out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const postJson = vi.fn(() => new Promise(() => {}));
      const client = { postJson, getJson: vi.fn(), callTool: vi.fn() } as unknown as ApiClient;
      render(
        <ApiProvider client={client}>
          <AppFrame
            spaceId={SPACE}
            appId={APP}
            app={{ name: "Reading list", iconUrl: "/app-icon/reading-list.svg" }}
            personId={SAM}
            mount="page"
            theme="light"
          />
        </ApiProvider>,
      );
      act(() => vi.advanceTimersByTime(APP_LOADER_DELAY_MS - 1));
      expect(loading()).toBeNull();
      act(() => vi.advanceTimersByTime(1));
      expect(loading()).toHaveTextContent("Opening Reading list");
      expect(loading()?.querySelector("img")).toHaveAttribute("src", "/app-icon/reading-list.svg");
      act(() => vi.advanceTimersByTime(APP_LOAD_TIMEOUT_MS - APP_LOADER_DELAY_MS));
      expect(loading()).toBeNull();
      expect(screen.getByRole("alert")).toHaveTextContent("taking too long");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("AppFrame", () => {
  it("opens a session and shows the app in a sandbox with no same-origin", async () => {
    const { container, postJson } = setup();
    const iframe = await waitFor(() => {
      const el = container.querySelector("iframe");
      if (!el) throw new Error("not yet");
      return el;
    });
    expect(postJson).toHaveBeenCalledWith(`/api/v1/spaces/${SPACE}/apps/${APP}/session`, {});
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(iframe.getAttribute("src")).toBe(opened.contentUrl);
    expect(iframe).toHaveAccessibleName("Reading list");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
  });

  it("answers the iframe's hello with the context and a private channel, and ignores anyone else's", async () => {
    const { container } = setup({
      mount: "inline",
      viewId: "main",
      props: { filter: "unread" },
      theme: "dark",
    });
    const iframe = await waitFor(() => {
      const el = container.querySelector("iframe");
      if (!el) throw new Error("not yet");
      return el;
    });
    const sent = vi.spyOn(iframe.contentWindow as Window, "postMessage");
    // A hello from some other window is not the app.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", { data: { type: "tp:hello", version: 1 }, source: window }),
      );
    });
    expect(initCall(sent)).toBeUndefined();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", { data: { type: "tp:hello", version: 1 }, source: iframe.contentWindow }),
      );
    });
    const { init } = appSide(sent);
    expect(init).toMatchObject({
      type: "tp:init",
      context: {
        appId: APP,
        theme: "dark",
        mount: "inline",
        viewId: "main",
        props: { filter: "unread" },
        person: { displayName: "Sam Rivera" },
      },
    });
    expect(sent.mock.calls[0]?.[1]).toBe("*");
  });

  it("relays a tool call to the server with the token the iframe never sees", async () => {
    const { container, postJson } = setup({}, () => ({ items: [] }));
    const { sent } = await connect(container);
    const app = appSide(sent);
    app.port.postMessage({ type: "call", id: 7, tool: "memory.search", args: { query: "tea" } });
    await waitFor(() => expect(app.received).toHaveLength(1));
    expect(app.received[0]).toEqual({ type: "response", id: 7, ok: true, value: { items: [] } });
    expect(postJson).toHaveBeenCalledWith("/api/v1/app-bridge/call", {
      token: opened.token,
      tool: "memory.search",
      args: { query: "tea" },
    });
    // The token is not in anything the app was sent.
    expect(JSON.stringify([app.init, app.received])).not.toContain(opened.token);
  });

  it("hands a refusal back to the app as an error with its code", async () => {
    const { container } = setup({}, () => {
      throw new ApiError("forbidden", "This app didn't declare tools:web.fetch.", { reason: "not_declared" });
    });
    const { sent } = await connect(container);
    const app = appSide(sent);
    app.port.postMessage({ type: "call", id: 1, tool: "web.fetch", args: {} });
    await waitFor(() => expect(app.received).toHaveLength(1));
    expect(app.received[0]).toEqual({
      type: "response",
      id: 1,
      ok: false,
      error: { code: "forbidden", message: "This app didn't declare tools:web.fetch." },
    });
  });

  it("drops malformed and unknown messages without answering", async () => {
    const { container, postJson } = setup();
    const { sent } = await connect(container);
    const app = appSide(sent);
    app.port.postMessage({ type: "call", id: "x", tool: 5 });
    app.port.postMessage({ type: "host", id: 1, method: "eval", args: {} });
    app.port.postMessage("nonsense");
    await settled();
    expect(app.received).toHaveLength(0);
    expect(postJson).not.toHaveBeenCalledWith("/api/v1/app-bridge/call", expect.anything());
  });

  it("does the page-only things itself: navigation and presenting", async () => {
    const onNavigate = vi.fn();
    const onPresent = vi.fn();
    const { container } = setup({ onNavigate, onPresent });
    const { sent } = await connect(container);
    const app = appSide(sent);
    app.port.postMessage({
      type: "host",
      id: 1,
      method: "nav.open",
      args: { view: "stats", props: { year: 2026 } },
    });
    app.port.postMessage({ type: "host", id: 2, method: "present" });
    await waitFor(() => expect(app.received).toHaveLength(2));
    expect(onNavigate).toHaveBeenCalledWith("stats", { year: 2026 });
    expect(onPresent).toHaveBeenCalled();
  });

  it("opens https and http links from a click, in a new tab without access to TurnPanel", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const now = vi.spyOn(Date, "now");
    const activation = { isActive: true };
    Object.defineProperty(navigator, "userActivation", { value: activation, configurable: true });
    const { container, postJson } = setup();
    const { sent } = await connect(container);
    const app = appSide(sent);
    const ask = async (id: number, url: string, at: number) => {
      now.mockReturnValue(at);
      app.port.postMessage({ type: "host", id, method: "link.open", args: { url } });
      await waitFor(() => expect(app.received.some((r) => (r as { id: number }).id === id)).toBe(true));
      return app.received.find((r) => (r as { id: number }).id === id);
    };
    expect(await ask(1, "https://docs.example.org/a", 10_000)).toMatchObject({ ok: true });
    expect(await ask(2, "http://wiki.example.org/b", 20_000)).toMatchObject({ ok: true });
    // Unsafe schemes never open.
    for (const [id, url] of [
      [3, "javascript:alert(1)"],
      [4, "file:///etc/passwd"],
      [5, "data:text/html,hi"],
      [6, "/relative"],
    ] as const) {
      expect(await ask(id, url, 30_000 + id * 2_000)).toMatchObject({
        ok: false,
        error: { code: "forbidden" },
      });
    }
    // A second link from the same click doesn't open.
    expect(await ask(7, "https://docs.example.org/c", 20_500)).toMatchObject({ ok: false });
    // Without a click or key press, nothing opens.
    activation.isActive = false;
    expect(await ask(8, "https://docs.example.org/d", 60_000)).toMatchObject({
      ok: false,
      error: { code: "forbidden" },
    });
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenNthCalledWith(1, "https://docs.example.org/a", "_blank", "noopener,noreferrer");
    expect(open).toHaveBeenNthCalledWith(2, "http://wiki.example.org/b", "_blank", "noopener,noreferrer");
    expect(postJson).not.toHaveBeenCalledWith(expect.stringContaining("link"), expect.anything());
    Reflect.deleteProperty(navigator, "userActivation");
    now.mockRestore();
    open.mockRestore();
  });

  it("opens links in the default browser inside the desktop shell", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    const w = window as unknown as { __TAURI__?: unknown };
    w.__TAURI__ = { core: { invoke }, event: { listen: vi.fn() } };
    Object.defineProperty(navigator, "userActivation", { value: { isActive: true }, configurable: true });
    const { container } = setup();
    const { sent } = await connect(container);
    const app = appSide(sent);
    app.port.postMessage({
      type: "host",
      id: 1,
      method: "link.open",
      args: { url: "https://docs.example.org/a" },
    });
    await waitFor(() => expect(app.received).toHaveLength(1));
    expect(app.received[0]).toMatchObject({ ok: true });
    expect(invoke).toHaveBeenCalledWith("plugin:opener|open_url", { url: "https://docs.example.org/a" });
    Reflect.deleteProperty(navigator, "userActivation");
    delete w.__TAURI__;
  });

  it("opens a job the app started, says when it is gone, and passes on a refusal", async () => {
    const onOpenJob = vi.fn();
    const { container, postJson } = setup({ onOpenJob }, (path, body) => {
      if (path !== "/api/v1/app-bridge/job") return {};
      const { jobId } = body as { jobId: string };
      if (jobId === "job_other") throw new ApiError("forbidden", "An app can open only the jobs it started.");
      if (jobId === "job_gone") return { jobId, state: "missing" };
      return {
        jobId,
        state: jobId === "job_old" ? "archived" : "available",
        title: "Summary",
        status: "idle",
      };
    });
    const { sent } = await connect(container);
    const app = appSide(sent);
    app.port.postMessage({ type: "host", id: 1, method: "job.check", args: { jobId: "job_mine" } });
    app.port.postMessage({ type: "host", id: 2, method: "job.open", args: { jobId: "job_mine" } });
    app.port.postMessage({ type: "host", id: 3, method: "job.open", args: { jobId: "job_gone" } });
    app.port.postMessage({ type: "host", id: 4, method: "job.open", args: { jobId: "job_other" } });
    app.port.postMessage({ type: "host", id: 5, method: "job.open", args: { jobId: "job_old" } });
    app.port.postMessage({ type: "host", id: 6, method: "job.open", args: {} });
    await waitFor(() => expect(app.received).toHaveLength(6));
    const byId = Object.fromEntries(app.received.map((r) => [(r as { id: number }).id, r]));
    expect(byId[1]).toMatchObject({ ok: true, value: { jobId: "job_mine", state: "available" } });
    expect(byId[2]).toMatchObject({ ok: true, value: { state: "available" } });
    expect(byId[3]).toMatchObject({ ok: true, value: { jobId: "job_gone", state: "missing" } });
    expect(byId[4]).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(byId[5]).toMatchObject({ ok: true, value: { state: "archived" } });
    expect(byId[6]).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    // Checking doesn't navigate; a missing or refused job doesn't either. An archived one opens read-only.
    expect(onOpenJob.mock.calls).toEqual([["job_mine"], ["job_old"]]);
    expect(postJson).toHaveBeenCalledWith("/api/v1/app-bridge/job", {
      token: opened.token,
      jobId: "job_mine",
    });
  });

  it("answers job.open with unavailable where the host can't navigate", async () => {
    const { container } = setup({}, (_path, body) => ({
      jobId: (body as { jobId: string }).jobId,
      state: "available",
    }));
    const { sent } = await connect(container);
    const app = appSide(sent);
    app.port.postMessage({ type: "host", id: 1, method: "job.open", args: { jobId: "job_mine" } });
    await waitFor(() => expect(app.received).toHaveLength(1));
    expect(app.received[0]).toMatchObject({ ok: false, error: { code: "unavailable" } });
  });

  it("draws the chat of a job the app started where the app says, and nothing for one it didn't", async () => {
    const { container, postJson } = setup({}, (path, body) => {
      if (path !== "/api/v1/app-bridge/job") return {};
      const { jobId } = body as { jobId: string };
      if (jobId === "job_other") throw new ApiError("forbidden", "An app can open only the jobs it started.");
      if (jobId === "job_gone") return { jobId, state: "missing" };
      return { jobId, state: "available", title: "Summary", status: "running" };
    });
    const { sent } = await connect(container);
    const app = appSide(sent);
    const box = { x: 16, y: 40, width: 320, height: 480 };
    const clip = { x: 16, y: 40, width: 320, height: 300 };
    // A box for a slot the host hasn't approved is ignored.
    app.port.postMessage({ type: "embed", slot: "chat-1", box, clip });
    app.port.postMessage({
      type: "host",
      id: 1,
      method: "job.embed",
      args: { slot: "chat-1", jobId: "job_mine", readOnly: true, compact: false },
    });
    app.port.postMessage({
      type: "host",
      id: 2,
      method: "job.embed",
      args: { slot: "chat-2", jobId: "job_other" },
    });
    app.port.postMessage({
      type: "host",
      id: 3,
      method: "job.embed",
      args: { slot: "chat-3", jobId: "job_gone" },
    });
    app.port.postMessage({
      type: "host",
      id: 4,
      method: "job.embed",
      args: { slot: "../x", jobId: "job_mine" },
    });
    await waitFor(() => expect(app.received).toHaveLength(4));
    const byId = Object.fromEntries(app.received.map((r) => [(r as { id: number }).id, r]));
    expect(byId[1]).toMatchObject({ ok: true, value: { jobId: "job_mine", state: "available" } });
    expect(byId[2]).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(byId[3]).toMatchObject({ ok: true, value: { state: "missing" } });
    expect(byId[4]).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(postJson).toHaveBeenCalledWith("/api/v1/app-bridge/job", {
      token: opened.token,
      jobId: "job_mine",
      purpose: "embed",
    });
    // Approved but not placed yet: kept, out of sight.
    expect(container.querySelector("[data-app-embeds]")?.hasAttribute("hidden")).toBe(true);
    app.port.postMessage({ type: "embed", slot: "chat-1", box, clip });
    await waitFor(() =>
      expect(container.querySelector("[data-app-embeds]")?.hasAttribute("hidden")).toBe(false),
    );
    const chats = screen.getAllByTestId("job-chat");
    expect(chats).toHaveLength(1);
    expect(chats[0]).toHaveAttribute("data-job", "job_mine");
    expect(chats[0]).toHaveAttribute("data-space", SPACE);
    expect(chats[0]).toHaveAttribute("data-read-only", "true");
    expect(chats[0]).toHaveAttribute("data-compact", "false");
    // Clipped to the part in view, and the whole box inside it.
    const layer = container.querySelector<HTMLElement>('[data-app-embed="chat-1"]') as HTMLElement;
    expect(layer.style).toMatchObject({ left: "16px", top: "40px", width: "320px", height: "300px" });
    expect((layer.firstElementChild as HTMLElement).style).toMatchObject({ height: "480px", top: "0px" });
    // Scrolled out of view: hidden, not unloaded.
    app.port.postMessage({ type: "embed", slot: "chat-1", box: null, clip: null });
    await waitFor(() => expect(layer.style.display).toBe("none"));
    expect(screen.getByTestId("job-chat")).toBeInTheDocument();
    // Options change in place; then the app removes it, and a late answer doesn't bring it back.
    app.port.postMessage({
      type: "host",
      id: 5,
      method: "job.embed",
      args: { slot: "chat-1", jobId: "job_mine", compact: true },
    });
    await waitFor(() => expect(screen.getByTestId("job-chat")).toHaveAttribute("data-compact", "true"));
    expect(screen.getByTestId("job-chat")).toHaveAttribute("data-read-only", "false");
    app.port.postMessage({ type: "unembed", slot: "chat-1" });
    await waitFor(() => expect(screen.queryByTestId("job-chat")).toBeNull());
  });

  it("refuses more chats than an app may embed, and any in print", async () => {
    const answer = (_path: string, body: unknown) => ({
      jobId: (body as { jobId: string }).jobId,
      state: "available",
    });
    const { container } = setup({}, answer);
    const { sent } = await connect(container);
    const app = appSide(sent);
    for (let i = 1; i <= 5; i++) {
      app.port.postMessage({
        type: "host",
        id: i,
        method: "job.embed",
        args: { slot: `chat-${i}`, jobId: "job_mine" },
      });
      await waitFor(() => expect(app.received).toHaveLength(i));
    }
    expect(app.received.slice(0, 4).every((r) => (r as { ok: boolean }).ok)).toBe(true);
    expect(app.received[4]).toMatchObject({ ok: false, error: { code: "conflict" } });

    const printed = setup({ mount: "print" }, answer);
    const p = appSide((await connect(printed.container)).sent);
    p.port.postMessage({
      type: "host",
      id: 1,
      method: "job.embed",
      args: { slot: "chat-1", jobId: "job_mine" },
    });
    await waitFor(() => expect(p.received).toHaveLength(1));
    expect(p.received[0]).toMatchObject({ ok: false, error: { code: "unavailable" } });
  });

  it("passes live events only for topics the app subscribed to and its grants allow, and only to the right person", async () => {
    let push: (e: SpaceAppsEvent) => void = () => {};
    const subscribe = vi.fn((_space: string, listener: (e: SpaceAppsEvent) => void) => {
      push = listener;
      return () => {};
    });
    const { container } = setup({ subscribe });
    const { sent } = await connect(container);
    const app = appSide(sent);
    app.port.postMessage({ type: "subscribe", topic: "db.changed" });
    app.port.postMessage({ type: "subscribe", topic: "memory.changed" });
    // The channel keeps order, so once this call is answered both subscriptions have been handled.
    app.port.postMessage({ type: "call", id: 1, tool: "storage.get", args: {} });
    await waitFor(() => expect(app.received).toHaveLength(1));
    app.received.length = 0;
    act(() => {
      push({ appId: APP, topic: "db.changed", data: { tables: ["items"] } });
      push({ appId: APP, topic: "storage.changed", data: { key: "a" } });
      push({ appId: "app_01jotheraaaaaaaaaaaaaaaaaa", topic: "db.changed", data: { tables: ["x"] } });
      push({ appId: APP, topic: "db.changed", data: { tables: ["mine"] }, personId: SAM });
      push({ appId: APP, topic: "db.changed", data: { tables: ["hers"] }, personId: "usr_priya" });
    });
    await settled();
    expect(app.received).toEqual([
      { type: "event", topic: "db.changed", data: { tables: ["items"] } },
      { type: "event", topic: "db.changed", data: { tables: ["mine"] } },
    ]);
  });

  it("tells the app when the theme changes", async () => {
    const api = fakeApi();
    const tree = (theme: "light" | "dark") => (
      <ApiProvider client={api.client}>
        <AppFrame spaceId={SPACE} appId={APP} personId={SAM} mount="page" theme={theme} />
      </ApiProvider>
    );
    const { container, rerender } = render(tree("light"));
    const { sent } = await connect(container);
    const app = appSide(sent);
    rerender(tree("dark"));
    await waitFor(() =>
      expect(app.received.some((m) => m.type === "context" && m.context.theme === "dark")).toBe(true),
    );
  });

  it("grows an inline card to the app's height, up to 640px", async () => {
    const { container } = setup({ mount: "inline" });
    const { iframe, sent } = await connect(container);
    const app = appSide(sent);
    app.port.postMessage({ type: "resize", height: 300 });
    await waitFor(() => expect(iframe.style.height).toBe("300px"));
    app.port.postMessage({ type: "resize", height: 5000 });
    await waitFor(() => expect(iframe.style.height).toBe("640px"));
  });

  it("sends the app's warnings and errors to the server for apps.logs, and not its plain logging", async () => {
    const { container, postJson } = setup({ viewId: "main" });
    const { sent } = await connect(container);
    const app = appSide(sent);
    app.port.postMessage({ type: "log", level: "log", text: "hello" });
    app.port.postMessage({ type: "log", level: "info", text: "still fine" });
    app.port.postMessage({ type: "log", level: "warn", text: "Shelf is almost full" });
    app.port.postMessage({
      type: "log",
      level: "error",
      text: "Cannot read the shelf (main.jsx:4)",
      source: "error",
    });
    await waitFor(
      () =>
        expect(postJson).toHaveBeenCalledWith("/api/v1/app-bridge/log", {
          token: opened.token,
          view: "main",
          entries: [
            { level: "warn", source: "console", message: "Shelf is almost full" },
            { level: "error", source: "error", message: "Cannot read the shelf (main.jsx:4)" },
          ],
        }),
      { timeout: 3000 },
    );
  });

  it("sends what is waiting when the app closes, and never fails the app if the server is unreachable", async () => {
    const { container, postJson, unmount } = setup({}, (path) => {
      if (path.endsWith("/log")) throw new ApiError("unavailable", "offline");
      return {};
    });
    const { sent } = await connect(container);
    appSide(sent).port.postMessage({ type: "log", level: "error", text: "Boom" });
    await settled();
    unmount();
    const paths = postJson.mock.calls.map((c) => c[0]);
    expect(paths.indexOf("/api/v1/app-bridge/log")).toBeGreaterThan(-1);
    expect(paths.indexOf("/api/v1/app-bridge/log")).toBeLessThan(paths.indexOf("/api/v1/app-bridge/close"));
  });

  it("closes the session when it goes away", async () => {
    const { container, postJson, unmount } = setup();
    await connect(container);
    unmount();
    expect(postJson).toHaveBeenCalledWith("/api/v1/app-bridge/close", { token: opened.token });
  });

  it("tells the page which edges have a drawer, now and when that changes", async () => {
    const { container } = setup();
    const iframe = await waitFor(() => {
      const el = container.querySelector("iframe");
      if (!el) throw new Error("not yet");
      return el;
    });
    const sent = vi.spyOn(iframe.contentWindow as Window, "postMessage");
    // The frame listens for the sides once its page is in.
    await waitFor(() => expect(swipe.sides).not.toBeNull());
    act(() => swipe.sides?.({ left: true, right: true }));
    expect(sent).toHaveBeenLastCalledWith({ type: "tp:gesture-sides", left: true, right: true }, "*");
    // A reload of the page (a new build) is told again.
    sent.mockClear();
    iframe.dispatchEvent(new Event("load"));
    expect(sent).toHaveBeenCalledWith({ type: "tp:gesture-sides", left: true, right: true }, "*");
  });

  it("tells the page which shortcut chords to relay, now and whenever it loads", async () => {
    const { container } = setup();
    const iframe = await waitFor(() => {
      const el = container.querySelector("iframe");
      if (!el) throw new Error("not yet");
      return el;
    });
    const sent = vi.spyOn(iframe.contentWindow as Window, "postMessage");
    iframe.dispatchEvent(new Event("load"));
    const told = sent.mock.calls.map((c) => c[0]).find((m) => m.type === "tp:shortcut-keys");
    expect(told).toMatchObject({ type: "tp:shortcut-keys", mac: expect.any(Boolean) });
    expect(told.chords).toContainEqual({ binding: "Mod+.", inInput: true });
    expect(told.chords).toContainEqual({ binding: "Mod+B", inInput: true });
    expect(told.chords).toContainEqual({ binding: "Mod+/", inInput: false });
    // Bare keys are someone typing in the app, so they are never asked for.
    expect(told.chords.map((c: { binding: string }) => c.binding)).not.toContain("?");
  });

  it("presses a shortcut relayed from its page on this window, only while focus is in the app", async () => {
    const { container } = setup();
    const { iframe, win } = await connect(container);
    const pressed: KeyboardEvent[] = [];
    const onKey = (e: KeyboardEvent) => pressed.push(e);
    window.addEventListener("keydown", onKey);
    const relay = (data: unknown, source: MessageEventSource | null = win) =>
      window.dispatchEvent(new MessageEvent("message", { data, source }));
    const key = {
      type: "tp:shortcut",
      key: ".",
      code: "Period",
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    };
    try {
      // Focus elsewhere: a page can't fire TurnPanel's shortcuts from the background.
      relay(key);
      expect(pressed).toHaveLength(0);

      iframe.focus();
      relay(key);
      expect(pressed).toHaveLength(1);
      expect(pressed[0]).toMatchObject({
        key: ".",
        code: "Period",
        metaKey: true,
        ctrlKey: false,
        cancelable: true,
      });

      // Not from this app's frame, without a modifier, or malformed: ignored.
      relay(key, window);
      relay({ ...key, metaKey: false });
      relay({ ...key, key: 7 });
      expect(pressed).toHaveLength(1);
    } finally {
      window.removeEventListener("keydown", onKey);
    }
  });

  it("passes an edge swipe relayed from its page on to the drawers, in this window's coordinates", async () => {
    swipe.forwarded = [];
    const { container, unmount } = setup();
    const { iframe, win } = await connect(container);
    iframe.getBoundingClientRect = () => ({ left: 0, top: 56, right: 390, bottom: 800 }) as DOMRect;
    const relay = (data: unknown, source: MessageEventSource | null = win) =>
      window.dispatchEvent(new MessageEvent("message", { data, source }));

    relay({ type: "tp:gesture", phase: "start", x: 6, y: 300 });
    relay({ type: "tp:gesture", phase: "move", x: 40, y: 302 });
    // Not from this app's frame, or not a gesture: ignored.
    relay({ type: "tp:gesture", phase: "move", x: 90, y: 302 }, window);
    relay({ type: "tp:gesture", phase: "move", x: "far", y: 302 });
    relay({ type: "tp:gesture", phase: "end", x: 0, y: 0 });
    expect(swipe.forwarded).toEqual([
      ["start", 6, 356],
      ["move", 40, 358],
      ["end", 0, 56],
    ]);

    // The frame going away mid-swipe drops it rather than leaving a drawer half open.
    relay({ type: "tp:gesture", phase: "start", x: 6, y: 300 });
    swipe.forwarded = [];
    unmount();
    expect(swipe.forwarded).toEqual([["cancel", 0, 0]]);
  });

  it("in the right column, asks its page for wheel events and fires them again on the frame", async () => {
    const { container } = setup({ mount: "sidebar" });
    const { iframe, win, sent } = await connect(container);
    iframe.dispatchEvent(new Event("load"));
    expect(sent).toHaveBeenCalledWith({ type: "tp:wheel-relay", on: true }, "*");
    const heard: CustomEvent[] = [];
    const onWheel = (e: Event) => heard.push(e as CustomEvent);
    container.addEventListener(RELAYED_WHEEL_EVENT, onWheel);
    const relay = (data: unknown, source: MessageEventSource | null = win) =>
      window.dispatchEvent(new MessageEvent("message", { data, source }));
    relay({ type: "tp:wheel", deltaX: 24, deltaY: 1, appScrolls: false });
    // Not from this app's frame, or malformed: ignored.
    relay({ type: "tp:wheel", deltaX: 24, deltaY: 1, appScrolls: false }, window);
    relay({ type: "tp:wheel", deltaX: "far", deltaY: 1, appScrolls: false });
    container.removeEventListener(RELAYED_WHEEL_EVENT, onWheel);
    expect(heard.map((e) => [e.target, e.detail])).toEqual([
      [iframe, { deltaX: 24, deltaY: 1, appScrolls: false }],
    ]);
  });

  it("elsewhere, tells its page not to relay wheel events and ignores any", async () => {
    const { container } = setup();
    const { iframe, win, sent } = await connect(container);
    iframe.dispatchEvent(new Event("load"));
    expect(sent).toHaveBeenCalledWith({ type: "tp:wheel-relay", on: false }, "*");
    const heard = vi.fn();
    container.addEventListener(RELAYED_WHEEL_EVENT, heard);
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "tp:wheel", deltaX: 24, deltaY: 1, appScrolls: false },
        source: win,
      }),
    );
    container.removeEventListener(RELAYED_WHEEL_EVENT, heard);
    expect(heard).not.toHaveBeenCalled();
  });

  it("says what went wrong when the app won't open, and tries again", async () => {
    let first = true;
    const postJson = vi.fn(async () => {
      if (first) {
        first = false;
        throw new ApiError("conflict", "Reading list is turned off.");
      }
      return opened;
    });
    const client = { postJson, getJson: vi.fn(), callTool: vi.fn() } as unknown as ApiClient;
    const { container } = render(
      <ApiProvider client={client}>
        <AppFrame spaceId={SPACE} appId={APP} personId={SAM} mount="page" theme="light" />
      </ApiProvider>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Reading list is turned off.");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
  });

  it("tells its page whether it can be seen, when that changes and whenever it loads, and lets go of focus", async () => {
    const api = fakeApi();
    const tree = (visible: boolean, outer = true) => (
      <ApiProvider client={api.client}>
        <AppVisibility visible={outer}>
          <AppFrame spaceId={SPACE} appId={APP} personId={SAM} mount="page" theme="light" visible={visible} />
        </AppVisibility>
      </ApiProvider>
    );
    const { container, rerender } = render(tree(true));
    const iframe = await waitFor(() => {
      const el = container.querySelector("iframe");
      if (!el) throw new Error("not yet");
      return el;
    });
    const sent = vi.spyOn(iframe.contentWindow as Window, "postMessage");
    iframe.dispatchEvent(new Event("load"));
    expect(sent).toHaveBeenCalledWith({ type: "tp:visibility", visible: true }, "*");
    iframe.focus();
    expect(document.activeElement).toBe(iframe);
    // jsdom keeps focus on a frame it is asked to blur; a browser moves it out.
    const blur = vi.spyOn(iframe, "blur");
    rerender(tree(false));
    expect(sent).toHaveBeenLastCalledWith({ type: "tp:visibility", visible: false }, "*");
    expect(blur).toHaveBeenCalled();
    sent.mockClear();
    iframe.dispatchEvent(new Event("load"));
    expect(sent).toHaveBeenCalledWith({ type: "tp:visibility", visible: false }, "*");
    rerender(tree(true));
    expect(sent).toHaveBeenLastCalledWith({ type: "tp:visibility", visible: true }, "*");
    // A place around it that hides it wins over the frame's own say.
    rerender(tree(true, false));
    expect(sent).toHaveBeenLastCalledWith({ type: "tp:visibility", visible: false }, "*");
  });

  it("opens again on the new build when the app is reinstalled or updated", async () => {
    let push: (e: SpaceAppsEvent) => void = () => {};
    const subscribe = vi.fn((_space: string, listener: (e: SpaceAppsEvent) => void) => {
      push = listener;
      return () => {};
    });
    const { container, postJson } = setup({ subscribe });
    await connect(container);
    const sessions = () => postJson.mock.calls.filter(([path]) => path.endsWith("/session")).length;
    expect(sessions()).toBe(1);
    // Another app's change is nothing to this one.
    act(() =>
      push({ appId: "app_01jotheraaaaaaaaaaaaaaaaaa", topic: "app.changed", data: { version: "2" } }),
    );
    await settled();
    expect(sessions()).toBe(1);
    act(() => push({ appId: APP, topic: "app.changed", data: { version: "1.1.0" } }));
    await waitFor(() => expect(sessions()).toBe(2));
    expect(postJson).toHaveBeenCalledWith("/api/v1/app-bridge/close", { token: opened.token });
    await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
  });

  it("opens again when the person asks to reload it", async () => {
    const { container, postJson } = setup();
    await connect(container);
    const sessions = () => postJson.mock.calls.filter(([path]) => path.endsWith("/session")).length;
    act(() => reloadApp(SPACE, "app_01jotheraaaaaaaaaaaaaaaaaa"));
    await settled();
    expect(sessions()).toBe(1);
    act(() => reloadApp(SPACE, APP));
    await waitFor(() => expect(sessions()).toBe(2));
  });

  it("opens again on its current build when its frame finds the build gone, once, then offers a Reload", async () => {
    const { container, postJson } = setup();
    const sessions = () => postJson.mock.calls.filter(([path]) => path.endsWith("/session")).length;
    const stale = async () => {
      const { win } = await connect(container);
      await act(async () => {
        window.dispatchEvent(new MessageEvent("message", { data: { type: "tp:stale-build" }, source: win }));
      });
    };
    // Not from the app's frame: nothing happens.
    await connect(container);
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: { type: "tp:stale-build" }, source: window }));
    });
    await settled();
    expect(sessions()).toBe(1);

    await stale();
    await waitFor(() => expect(sessions()).toBe(2));
    // Gone again right after: no loop, a clear message, never the server's error.
    await stale();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This app was updated, but its new version didn't open.");
    expect(alert).not.toHaveTextContent("not_found");
    expect(container.querySelector("iframe")).toBeNull();
    await settled();
    expect(sessions()).toBe(2);

    await userEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(sessions()).toBe(3));
    await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    // After the person's own reload it may reopen on its own once again.
    await stale();
    await waitFor(() => expect(sessions()).toBe(4));
  });

  it("reopens on its own again once the guard has passed", async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, "now");
    try {
      const { container, postJson } = setup();
      const sessions = () => postJson.mock.calls.filter(([path]) => path.endsWith("/session")).length;
      const stale = async () => {
        const { win } = await connect(container);
        await act(async () => {
          window.dispatchEvent(
            new MessageEvent("message", { data: { type: "tp:stale-build" }, source: win }),
          );
        });
      };
      now.mockReturnValue(start);
      await stale();
      await waitFor(() => expect(sessions()).toBe(2));
      now.mockReturnValue(start + STALE_RELOAD_GUARD_MS);
      await stale();
      await waitFor(() => expect(sessions()).toBe(3));
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      now.mockRestore();
    }
  });

  it("holds a reload on a new build while the person is typing in the app, until they pause", async () => {
    let push: (e: SpaceAppsEvent) => void = () => {};
    const subscribe = vi.fn((_space: string, listener: (e: SpaceAppsEvent) => void) => {
      push = listener;
      return () => {};
    });
    const { container, postJson } = setup({ subscribe });
    const { iframe, win } = await connect(container);
    const sessions = () => postJson.mock.calls.filter(([path]) => path.endsWith("/session")).length;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      iframe.focus();
      const typed = () =>
        window.dispatchEvent(new MessageEvent("message", { data: { type: "tp:typing" }, source: win }));
      typed();
      act(() => push({ appId: APP, topic: "app.changed", data: { version: "1.1.0" } }));
      expect(sessions()).toBe(1);
      // Still typing: the wait starts again from the last key.
      act(() => vi.advanceTimersByTime(TYPING_PAUSE_MS - 500));
      typed();
      act(() => vi.advanceTimersByTime(TYPING_PAUSE_MS - 500));
      expect(sessions()).toBe(1);
      // A second change while waiting doesn't reload twice.
      act(() => push({ appId: APP, topic: "app.changed", data: { version: "1.2.0" } }));
      act(() => vi.advanceTimersByTime(500));
      expect(sessions()).toBe(2);
      act(() => vi.advanceTimersByTime(TYPING_PAUSE_MS * 2));
      expect(sessions()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

it.each([true, false])(
  "forwards account invalidations only to permitted SDK widgets (granted: %s)",
  async (granted) => {
    let push: ((event: unknown) => void) | undefined;
    const stream = {
      close() {},
      subscribe(_topic: string, _seq: unknown, listener: (event: unknown) => void) {
        push = listener;
        return () => {};
      },
    } as unknown as StreamClient;
    const api = fakeApi();
    api.postJson.mockImplementation(async () => ({
      ...opened,
      topics: granted ? ["usage.changed", "account.changed"] : [],
    }));
    const { container } = render(
      <StreamProvider client={stream}>
        <ApiProvider client={api.client}>
          <AppFrame spaceId={SPACE} appId={APP} personId={SAM} mount="sidebar" theme="light" />
        </ApiProvider>
      </StreamProvider>,
    );
    const { sent } = await connect(container);
    const app = appSide(sent);
    await act(async () => {
      app.port.postMessage({ type: "subscribe", topic: "usage.changed" });
      await settled();
    });
    await act(async () => {
      push?.({ type: "usage.changed", personId: SAM, harness: "codex" });
      await settled();
    });
    const events = app.received.filter((message) => message.type === "event");
    expect(events).toEqual(granted ? [{ type: "event", topic: "usage.changed", data: {} }] : []);
  },
);
