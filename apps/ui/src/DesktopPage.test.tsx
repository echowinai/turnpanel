import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { encodeLiveFrame } from "@turnpanel/api/browser-live";
import { Outlet } from "react-router";
import { expect, it, vi } from "vitest";
import { StreamProvider } from "./api/hooks";
import type { StreamClient } from "./api/stream";
import { JobDesktopPreview } from "./DesktopJob";
import { DesktopPage } from "./DesktopPage";
import { marketing, sam, superSpace } from "./testing/fixtures";
import { renderPage } from "./testing/harness";

it("redirects a Computer desktop link to Jobs without opening a stream", async () => {
  try {
    renderPage(<DesktopPage />, {
      path: `/spaces/${superSpace.id}/desktop`,
      routes: [
        {
          element: <Outlet context={superSpace} />,
          children: [
            { path: "/spaces/:spaceId/desktop", element: <DesktopPage /> },
            { path: "/spaces/:spaceId/jobs", element: <div>Computer jobs</div> },
          ],
        },
      ],
    });
    expect(await screen.findByText("Computer jobs")).toBeInTheDocument();
  } finally {
    cleanup();
  }
});

it("shows the member display and gates keyboard input on taking control", async () => {
  const input = vi.fn(),
    close = vi.fn();
  const open = vi.fn((_topic: string, _handlers: Parameters<StreamClient["open"]>[1]) => ({ input, close }));
  const client = { open, close: vi.fn(), onStatusChange: () => () => {} } as unknown as StreamClient;
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:desktop");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  try {
    renderPage(
      <StreamProvider client={client}>
        <DesktopPage />
      </StreamProvider>,
      { space: { ...marketing, sandbox: "container" } },
    );
    await screen.findByText("Connecting to your desktop…");
    const first = open.mock.calls[0];
    if (!first) throw Error("Missing desktop subscription");
    const [topic, handlers] = first;
    expect(topic).toEqual(`desktop:${marketing.id}`);
    act(() =>
      handlers.onBinary(
        encodeLiveFrame("view", {
          width: 1280,
          height: 800,
          seq: 1,
          keyframe: true,
          codec: "jpeg",
          captureTime: 1,
          payload: Uint8Array.of(255, 216),
        }),
        "view",
      ),
    );
    const image = screen.getByAltText("Live desktop");
    const controls = within(screen.getByRole("group", { name: "Desktop controls" }));
    expect(controls.getByRole("button", { name: "Paste" })).toHaveAttribute("aria-disabled", "true");
    expect(controls.getByRole("button", { name: "Full screen" })).toHaveAttribute("aria-pressed", "false");

    fireEvent.wheel(image, { deltaY: 30 });
    fireEvent.keyDown(image, { key: "a" });
    expect(input).not.toHaveBeenCalled();
    vi.spyOn(image, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 10, 640, 400));
    const click = () => {
      fireEvent.pointerDown(image, { clientX: 110, clientY: 60, button: 0 });
      fireEvent.pointerUp(image, { clientX: 110, clientY: 60, button: 0 });
    };
    click();
    expect(input.mock.calls).toEqual([[{ action: "take" }]]);
    act(() => handlers.onEvent({ control: false, browser: true }));
    expect(screen.getByText("Another session has control.")).toBeInTheDocument();
    input.mockClear();
    click();
    expect(input.mock.calls).toEqual([[{ action: "take" }]]);
    act(() => handlers.onEvent({ control: true, browser: true }));
    expect(input.mock.calls.slice(1)).toEqual([
      [{ action: "down", x: 200, y: 100, button: 1 }],
      [{ action: "up", x: 200, y: 100, button: 1 }],
    ]);
    expect(image).toHaveFocus();
    expect(controls.getByRole("button", { name: "Paste" })).toHaveAttribute("aria-disabled", "false");
    expect(controls.getByRole("button", { name: "Release control" })).toHaveAttribute("aria-pressed", "true");
    expect(image).toHaveClass("cursor-default");
    fireEvent.wheel(image, { clientX: 110, clientY: 60, deltaY: 32 });
    expect(input).toHaveBeenLastCalledWith({ action: "scroll", x: 200, y: 100, button: 5, distance: 64 });
    fireEvent.wheel(image, { clientX: 110, clientY: 60, deltaY: -3, deltaMode: 1 });
    expect(input).toHaveBeenLastCalledWith({ action: "scroll", x: 200, y: 100, button: 4, distance: 120 });
    fireEvent.click(screen.getByRole("button", { name: "Release control" }));
    act(() => handlers.onEvent({ control: false, browser: true }));
    fireEvent.click(screen.getByRole("button", { name: "Take control" }));
    expect(input).toHaveBeenCalledWith({ action: "take" });
    act(() => handlers.onEvent({ control: true, browser: true }));
    fireEvent.keyDown(image, { key: "a" });
    expect(input).toHaveBeenLastCalledWith({ action: "text", text: "a" });
    fireEvent.click(screen.getByRole("button", { name: "Open Chromium" }));
    expect(input).toHaveBeenLastCalledWith({ action: "browser" });
    expect(screen.queryByRole("button", { name: "Close window" })).toBeNull();
    const key = { action: "key", key: "q", mods: ["logo"] };
    input.mockClear();
    fireEvent.keyDown(image, { key: "F4", altKey: true });
    fireEvent.keyDown(image, { key: "F4", altKey: true, repeat: true });
    expect(input.mock.calls).toEqual([[key]]);
    cleanup();
    expect(close).toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith("blob:desktop");
  } finally {
    create.mockRestore();
    revoke.mockRestore();
  }
});

/** A connected desktop in full screen, through the fallback that jsdom and iPhone Safari share. */
async function fullScreenDesktop() {
  const input = vi.fn();
  const open = vi.fn((_topic: string, _handlers: Parameters<StreamClient["open"]>[1]) => ({
    input,
    close: vi.fn(),
  }));
  const client = { open, close: vi.fn(), onStatusChange: () => () => {} } as unknown as StreamClient;
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:desktop");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  renderPage(
    <StreamProvider client={client}>
      <DesktopPage />
    </StreamProvider>,
    { space: { ...marketing, sandbox: "container" } },
  );
  await screen.findByText("Connecting to your desktop…");
  const handlers = open.mock.calls[0]?.[1];
  if (!handlers) throw Error("Missing desktop subscription");
  const connect = () =>
    act(() =>
      handlers.onBinary(
        encodeLiveFrame("view", {
          width: 1280,
          height: 800,
          seq: 1,
          keyframe: true,
          codec: "jpeg",
          captureTime: 1,
          payload: Uint8Array.of(255, 216),
        }),
        "view",
      ),
    );
  connect();
  const image = screen.getByAltText("Live desktop");
  const header = screen.getByRole("group", { name: "Desktop controls" }).closest("header");
  if (!header) throw Error("Missing desktop header");
  const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
  const button = (name: string) => screen.getByRole("button", { name });
  vi.useFakeTimers();
  return { input, handlers, image, header, wait, button };
}
const endFullScreenDesktop = () => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
};

it("floats the bar in full screen and hides it when unused", async () => {
  try {
    const { input, handlers, image, header, wait, button } = await fullScreenDesktop();
    wait(60000);
    expect(header).not.toHaveClass("absolute");
    expect(header).not.toHaveClass("opacity-0");

    fireEvent.click(button("Full screen"));
    expect(header).toHaveClass("absolute");
    expect(header).not.toHaveClass("opacity-0");
    wait(3000);
    expect(header).toHaveClass("opacity-0", "pointer-events-none");

    // A flick past the edge, a drag along it and a finger on it all leave the bar hidden.
    fireEvent.pointerMove(image, { clientY: 0, pointerType: "mouse" });
    wait(150);
    fireEvent.pointerMove(image, { clientY: 60, pointerType: "mouse" });
    wait(1000);
    fireEvent.pointerMove(image, { clientY: 0, buttons: 1, pointerType: "mouse" });
    wait(1000);
    fireEvent.pointerMove(image, { clientY: 0, pointerType: "touch" });
    wait(1000);
    expect(header).toHaveClass("opacity-0");

    fireEvent.pointerMove(image, { clientY: 2, pointerType: "mouse" });
    wait(200);
    expect(header).not.toHaveClass("opacity-0");
    fireEvent.pointerMove(header, { clientY: 20, pointerType: "mouse" });
    wait(60000);
    expect(header).not.toHaveClass("opacity-0");
    fireEvent.pointerOut(header, { pointerType: "mouse", relatedTarget: image });
    wait(600);
    expect(header).toHaveClass("opacity-0");

    // The edge does not swallow input meant for the desktop.
    act(() => handlers.onEvent({ control: true, browser: false }));
    fireEvent.pointerMove(image, { clientY: 0, pointerType: "mouse" });
    expect(input).toHaveBeenLastCalledWith(expect.objectContaining({ action: "move" }));
    fireEvent.keyDown(image, { key: "Escape" });
    expect(input).toHaveBeenLastCalledWith({ action: "key", key: "Escape", mods: [] });
    wait(200);
    expect(header).not.toHaveClass("opacity-0");
    fireEvent.pointerDown(image, { button: 0, pointerType: "mouse" });
    expect(header).toHaveClass("opacity-0");

    fireEvent.click(button("Exit full screen"));
    expect(header).not.toHaveClass("absolute");
    expect(header).not.toHaveClass("opacity-0");
    expect(screen.queryByRole("button", { name: "Show desktop controls" })).toBeNull();
  } finally {
    endFullScreenDesktop();
  }
});

it("reaches the hidden full-screen bar by keyboard and by touch", async () => {
  try {
    const { image, header, wait, button } = await fullScreenDesktop();
    fireEvent.click(button("Full screen"));
    wait(3000);

    fireEvent.keyDown(document.body, { key: "Tab" });
    act(() => button("Exit full screen").focus());
    wait(60000);
    expect(header).not.toHaveClass("opacity-0");
    act(() => button("Exit full screen").blur());
    expect(header).toHaveClass("opacity-0");

    const handle = button("Show desktop controls");
    fireEvent.pointerDown(handle, { pointerType: "touch" });
    fireEvent.click(handle);
    expect(header).not.toHaveClass("opacity-0");
    expect(handle).not.toBeInTheDocument();
    wait(2000);
    // Using the bar starts the wait again.
    fireEvent.pointerDown(button("Paste"), { pointerType: "touch" });
    wait(2000);
    expect(header).not.toHaveClass("opacity-0");
    fireEvent.pointerDown(image, { pointerType: "touch" });
    expect(header).toHaveClass("opacity-0");
  } finally {
    endFullScreenDesktop();
  }
});

it("shows the full-screen bar when control is refused or the desktop drops", async () => {
  try {
    const { handlers, image, header, wait, button } = await fullScreenDesktop();
    fireEvent.click(button("Full screen"));
    wait(3000);
    fireEvent.pointerDown(image, { button: 0, pointerType: "mouse" });
    act(() => handlers.onEvent({ control: false, browser: false }));
    expect(header).not.toHaveClass("opacity-0");
    expect(screen.getByText("Another session has control.")).toBeInTheDocument();
    wait(3000);
    expect(header).toHaveClass("opacity-0");

    act(() => handlers.onError?.("unavailable", "Desktop unavailable"));
    wait(60000);
    expect(header).not.toHaveClass("opacity-0");
    expect(button("Exit full screen")).toBeInTheDocument();
  } finally {
    endFullScreenDesktop();
  }
});

it("follows native full screen, including leaving it with Escape", async () => {
  let element: Element | null = null;
  Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => element });
  try {
    const { header, wait, button } = await fullScreenDesktop();
    const panel = header.parentElement as HTMLElement;
    const change = (next: Element | null) => {
      element = next;
      act(() => void document.dispatchEvent(new Event("fullscreenchange")));
    };
    panel.requestFullscreen = async () => change(panel);
    await act(async () => void fireEvent.click(button("Full screen")));
    wait(3000);
    expect(header).toHaveClass("absolute", "opacity-0");
    // The browser takes Escape for itself and only reports the change.
    change(null);
    expect(header).not.toHaveClass("absolute");
    expect(header).not.toHaveClass("opacity-0");
  } finally {
    Reflect.deleteProperty(document, "fullscreenElement");
    endFullScreenDesktop();
  }
});

it("reviews the assigned desktop and reconnects only after approval and health", async () => {
  const open = vi.fn((_topic: string, _handlers: Parameters<StreamClient["open"]>[1]) => ({
    input: vi.fn(),
    close: vi.fn(),
  }));
  const client = { open, close: vi.fn(), onStatusChange: () => () => {} } as unknown as StreamClient;
  let approved = false;
  const revision = "a".repeat(64);
  const service = () => ({
    id: "svc_desk",
    name: "desktop-sam",
    runAs: "sam",
    createdBy: { personId: sam.id },
    definition: { command: ["turnpanel-desktop", "run"] },
    authorization: { personId: sam.id, state: approved ? "member" : "pending", revision },
    status: approved ? "running" : "stopped",
    health: approved ? "healthy" : "unknown",
  });
  const { callTool } = renderPage(
    <StreamProvider client={client}>
      <DesktopPage />
    </StreamProvider>,
    {
      space: { ...marketing, sandbox: "container" },
      tools: {
        "services.list": () => ({ items: [service()] }),
        "services.consent": () => {
          approved = true;
          return { service: service() };
        },
      },
    },
  );
  await screen.findByText("Connecting to your desktop…");
  act(() => open.mock.calls[0]?.[1].onError?.("unavailable", "Desktop unavailable"));
  fireEvent.click(await screen.findByRole("button", { name: "Review desktop access" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText("turnpanel-desktop run")).toBeInTheDocument();
  expect(approved).toBe(false);
  fireEvent.click(within(dialog).getByRole("button", { name: "Allow to run as me" }));
  await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
  expect(callTool).toHaveBeenCalledWith(
    "services.consent",
    { id: "svc_desk", grant: true, revision },
    expect.anything(),
  );
});

it("opens a view-only preview only for the controlling job and closes it on release", async () => {
  const input = vi.fn(),
    close = vi.fn();
  const open = vi.fn((_topic: string, _handlers: Parameters<StreamClient["open"]>[1]) => ({ input, close }));
  const stream = { open, close: vi.fn(), onStatusChange: () => () => {} } as unknown as StreamClient;
  try {
    renderPage(
      <StreamProvider client={stream}>
        <JobDesktopPreview space={marketing.id} jobId="job_demo" />
      </StreamProvider>,
    );
    await waitFor(() => expect(open).toHaveBeenCalledWith(`desktop-job:${marketing.id}`, expect.anything()));
    const notify = (jobId: string | null) => act(() => open.mock.calls[0]?.[1].onEvent({ jobId }));
    notify("job_other");
    expect(screen.queryByLabelText("Desktop preview")).toBeNull();
    notify("job_demo");
    await waitFor(() => expect(open).toHaveBeenCalledWith(`desktop:${marketing.id}`, expect.anything()));
    const link = screen.getByRole("link", { name: "Open live desktop" });
    expect(link).toHaveAttribute("href", `/spaces/${marketing.id}/desktop`);
    fireEvent.pointerDown(within(link).getByAltText(""));
    expect(input).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("Minimize desktop preview"));
    expect(close).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByLabelText("Expand desktop preview"));
    notify(null);
    expect(screen.queryByLabelText("Desktop preview")).toBeNull();
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    cleanup();
  }
});

it("resubscribes after a node outage but stops on access loss", async () => {
  const open = vi.fn((_topic: string, _handlers: Parameters<StreamClient["open"]>[1]) => ({
    input: vi.fn(),
    close: vi.fn(),
  }));
  const stream = { open, close: vi.fn(), onStatusChange: () => () => {} } as unknown as StreamClient;
  try {
    renderPage(
      <StreamProvider client={stream}>
        <JobDesktopPreview space={marketing.id} jobId="job_demo" />
      </StreamProvider>,
    );
    await waitFor(() => expect(open).toHaveBeenCalledOnce());
    vi.useFakeTimers();
    act(() => {
      open.mock.calls[0]?.[1].onError?.("unavailable", "Node offline");
      vi.advanceTimersByTime(1000);
    });
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[1]?.[0]).toBe(`desktop-job:${marketing.id}`);
    act(() => {
      open.mock.calls[1]?.[1].onError?.("forbidden", "Access revoked");
      vi.advanceTimersByTime(30000);
    });
    expect(open).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    cleanup();
  }
});
