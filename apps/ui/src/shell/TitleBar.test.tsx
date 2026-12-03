import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderPage } from "../testing/harness";
import { TitleBar, type TitleBarProps } from "./TitleBar";

const calls: { command: string; args?: Record<string, unknown> }[] = [];

function desktop(state: Record<string, unknown>) {
  calls.length = 0;
  (window as unknown as { __TAURI__: unknown }).__TAURI__ = {
    core: {
      invoke: async (command: string, args?: Record<string, unknown>) => {
        calls.push({ command, args });
        return command === "window_state" || command === "window_control" ? state : null;
      },
    },
    event: { listen: async () => () => {} },
  };
}

afterEach(() => {
  delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
});

const show = (props: Partial<TitleBarProps> = {}) =>
  renderPage(
    <TitleBar
      nav={null}
      searchHint="Ctrl K"
      onSearch={() => {}}
      recentsToggle={<button type="button">Recent</button>}
      {...props}
    />,
    {},
  );

describe("title bar", () => {
  it("shows the open job's name with its emoji split off, and its state in words", () => {
    show({ openJob: { title: "📊 Weekly digest", status: "waiting" } });
    expect(screen.getByText("Weekly digest")).toBeInTheDocument();
    expect(screen.getByText("📊")).toBeInTheDocument();
    expect(screen.getByText("Needs you")).toBeInTheDocument();
  });

  it("opens search from the bar", async () => {
    const onSearch = vi.fn();
    show({ onSearch });
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(onSearch).toHaveBeenCalled();
  });

  it("pads its right end like its left, so the last control sits as far from the edge as the first", async () => {
    show();
    const last = await screen.findByRole("button", { name: "Recent" });
    const header = document.querySelector("header") as HTMLElement;
    const classes = header.className.split(" ");
    expect(classes).toContain("pl-[max(0.5rem,var(--safe-left,0px))]");
    expect(classes).toContain("pr-[max(0.5rem,var(--safe-right,0px))]");
    expect(classes.filter((c) => /^(\w+:)*pr-/.test(c))).toHaveLength(1);
    // Nothing follows the last control to hold space after it.
    expect(header.lastElementChild?.lastElementChild).toBe(last);
  });

  it("has no notifications bell: the inbox lives on the rail", () => {
    show();
    expect(screen.queryByRole("button", { name: /^Notifications/ })).not.toBeInTheDocument();
  });

  it("draws no window controls in a browser", () => {
    show();
    expect(screen.queryByRole("button", { name: "Minimize" })).not.toBeInTheDocument();
  });

  it("draws the controls where the shell has no frame, and each calls the shell", async () => {
    desktop({ maximized: false, fullScreen: false, pageControls: true, macInset: 0 });
    show();
    await userEvent.click(await screen.findByRole("button", { name: "Minimize" }));
    await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    const actions = calls.filter((c) => c.command === "window_control").map((c) => c.args?.action);
    expect(actions).toEqual(["minimize", "toggle-maximize", "close"]);
  });

  it("keeps clear of the macOS traffic lights and draws no controls of its own", async () => {
    desktop({ maximized: false, fullScreen: false, pageControls: false, macInset: 78 });
    show();
    await waitFor(() => expect(document.querySelector("header")).toHaveStyle({ paddingLeft: "78px" }));
    expect(screen.queryByRole("button", { name: "Minimize" })).not.toBeInTheDocument();
  });

  it("starts moving the window on mouse down over the bar, but not over a button", async () => {
    desktop({ maximized: false, fullScreen: false, pageControls: false, macInset: 0 });
    show();
    await waitFor(() => expect(calls.some((c) => c.command === "window_state")).toBe(true));
    await screen.findByRole("button", { name: "Search" });
    await waitFor(() => expect(document.querySelector("header")).toBeTruthy());
    // Let the state arrive so the bar knows it is in the shell.
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.mouseDown(screen.getByRole("button", { name: "Search" }), { button: 0 });
    expect(calls.some((c) => c.command === "window_start_drag")).toBe(false);
    fireEvent.mouseDown(document.querySelector("header") as HTMLElement, { button: 0, detail: 1 });
    expect(calls.some((c) => c.command === "window_start_drag")).toBe(true);
    fireEvent.mouseDown(document.querySelector("header") as HTMLElement, { button: 0, detail: 2 });
    expect(calls.some((c) => c.command === "window_control" && c.args?.action === "toggle-maximize")).toBe(
      true,
    );
  });
});
