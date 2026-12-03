import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";
import { MotionProvider } from "../motion";
import { drawerMotionStyle } from "./edge-swipe";
import { Frame } from "./Frame";
import { useFrameLayout } from "./frame-layout";

/** `isWide` false makes every max-width query match, as a phone does. */
function media(isWide: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query.includes("max-width") ? !isWide : isWide,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

function Harness({ notice }: { notice?: ReactNode }) {
  const layout = useFrameLayout("person_1");
  return (
    <>
      <button type="button" onClick={layout.toggleLeft}>
        toggle left
      </button>
      <button type="button" onClick={layout.toggleRight}>
        toggle right
      </button>
      <button type="button" data-nav-toggle="" onClick={() => layout.setNavOpen((o) => !o)}>
        open nav
      </button>
      <Frame
        layout={layout}
        renderRail={() => <nav aria-label="rail">rail</nav>}
        renderPanel={({ onNavigate }) => (
          <aside aria-label="panel">
            <button type="button" onClick={onNavigate}>
              pick a job
            </button>
          </aside>
        )}
        renderRecents={({ collapsed, onToggle, fillWidth }) => (
          <aside aria-label="recents" data-collapsed={collapsed} data-fill={fillWidth ? "" : undefined}>
            <button type="button" onClick={onToggle}>
              recents chevron
            </button>
          </aside>
        )}
        notice={notice}
      >
        <main>sheet</main>
      </Frame>
    </>
  );
}

const mount = (notice?: ReactNode) =>
  render(
    <MemoryRouter>
      <MotionProvider>
        <Harness notice={notice} />
      </MotionProvider>
    </MemoryRouter>,
  );

const KEY = (name: string) => `turnpanel.ui.person_1.${name}`;

describe("the frame body", () => {
  beforeEach(() => {
    window.localStorage.clear();
    media(true);
  });

  it("floats the notice over the sheet, outside the rail, panel and recents, and takes no room with or without one", () => {
    const { unmount } = mount(<section aria-label="Update available">v1.4.2</section>);
    const notice = screen.getByRole("region", { name: "Update available" });
    const slot = notice.parentElement as HTMLElement;
    expect(slot).toHaveAttribute("data-frame-notice");
    // Beside the sheet's own box in the same column, but out of flow over its bottom left corner: the column
    // positions it and the sheet keeps the column's whole height.
    expect(slot.previousElementSibling).toContainElement(screen.getByText("sheet"));
    expect(slot.parentElement?.className).toContain("relative");
    expect(slot.className).toMatch(/(^| )absolute( |$)/);
    expect(slot.className).not.toContain("shrink-0");
    expect(slot.className).toContain("bottom-[calc(0.5rem+var(--safe-bottom");
    // Above the sheet's own layers, under the phone drawer (z-[70]), its scrim (z-[60]) and dialogs (z-50).
    expect(slot.className).toMatch(/(^| )z-40( |$)/);
    expect(slot.className).toContain("[.keyboard-open_&]:hidden");
    for (const name of ["rail", "panel", "recents"])
      expect(screen.getByLabelText(name)).not.toContainElement(notice);
    unmount();
    const empty = mount();
    expect(empty.container.querySelector("[data-frame-notice]")?.childElementCount).toBe(0);
    expect(empty.container.querySelector("[data-frame-notice]")?.className).toContain("empty:hidden");
  });

  it("resizes the left column with the keyboard in 10px steps, 50 with Shift, and remembers the width", async () => {
    mount();
    const handle = screen.getByRole("separator", { name: "Resize left sidebar" });
    expect(handle).toHaveAttribute("aria-valuenow", "240");
    handle.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(handle).toHaveAttribute("aria-valuenow", "250");
    await userEvent.keyboard("{Shift>}{ArrowLeft}{/Shift}");
    expect(handle).toHaveAttribute("aria-valuenow", "220");
    await userEvent.keyboard("{End}");
    expect(handle).toHaveAttribute("aria-valuenow", "480");
    expect(window.localStorage.getItem(KEY("panelWidth"))).toBe("480");
    await userEvent.keyboard("{Home}");
    expect(handle).toHaveAttribute("aria-valuenow", "220");
  });

  it("resizes the right column toward the left and keeps its own width", async () => {
    mount();
    const handle = screen.getByRole("separator", { name: "Resize right sidebar" });
    expect(handle).toHaveAttribute("aria-valuenow", "256");
    handle.focus();
    // The handle is on the column's left edge: ArrowLeft widens it.
    await userEvent.keyboard("{ArrowLeft}");
    expect(handle).toHaveAttribute("aria-valuenow", "266");
    expect(window.localStorage.getItem(KEY("recentsWidth"))).toBe("266");
  });

  it("follows a pointer drag and commits the width on release", () => {
    mount();
    const handle = screen.getByRole("separator", { name: "Resize left sidebar" });
    handle.setPointerCapture = () => {};
    handle.releasePointerCapture = () => {};
    handle.hasPointerCapture = () => true;
    fireEvent.pointerDown(handle, { button: 0, clientX: 300, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 380, pointerId: 1 });
    expect(handle).toHaveAttribute("aria-valuenow", "320");
    expect(window.localStorage.getItem(KEY("panelWidth"))).toBeNull();
    fireEvent.pointerUp(handle, { clientX: 380, pointerId: 1 });
    expect(window.localStorage.getItem(KEY("panelWidth"))).toBe("320");
  });

  it("restores the remembered widths and the collapsed column", async () => {
    window.localStorage.setItem(KEY("panelWidth"), "300");
    window.localStorage.setItem(KEY("panelOpen"), "false");
    mount();
    expect(screen.queryByRole("separator", { name: "Resize left sidebar" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "toggle left" }));
    expect(await screen.findByRole("separator", { name: "Resize left sidebar" })).toHaveAttribute(
      "aria-valuenow",
      "300",
    );
    expect(window.localStorage.getItem(KEY("panelOpen"))).toBe("true");
  });

  it("collapses the right column to its strip, and the strip has no handle", async () => {
    mount();
    expect(screen.getAllByLabelText("recents")[0]).toHaveAttribute("data-collapsed", "false");
    await userEvent.click(screen.getByRole("button", { name: "toggle right" }));
    expect(screen.getAllByLabelText("recents")[0]).toHaveAttribute("data-collapsed", "true");
    expect(screen.queryByRole("separator", { name: "Resize right sidebar" })).not.toBeInTheDocument();
    expect(window.localStorage.getItem(KEY("recentsOpen"))).toBe("false");
  });

  it("docks the panel at tablet widths and keeps it open when choosing a row", async () => {
    window.matchMedia = ((query: string) => ({
      matches: query === "(max-width: 960px)",
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    mount();
    expect(screen.getByLabelText("panel")).toBeInTheDocument();
    const panel = (await screen.findAllByLabelText("panel"))[0] as HTMLElement;
    // A row picked in a docked panel keeps navigation available.
    await userEvent.click(within(panel).getByRole("button", { name: "pick a job" }));
    expect(screen.getByLabelText("panel")).toBeInTheDocument();
  });

  it("is one full-bleed drawer on a phone: rail and panel together, no resize handle, closed by its edge button", async () => {
    media(false);
    mount();
    expect(document.querySelector("[data-mobile-drawer-collapse]")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "open nav" }));
    const collapse = await screen.findByRole("button", { name: "Collapse sidebar" });
    const drawer = collapse.parentElement as HTMLElement;
    expect(drawer.style.width).toBe("100%");
    expect(within(drawer).getByLabelText("rail")).toBeInTheDocument();
    expect(within(drawer).getByLabelText("panel")).toBeInTheDocument();
    await userEvent.click(collapse);
    await waitFor(
      () => expect(screen.queryByRole("button", { name: "Collapse sidebar" })).not.toBeInTheDocument(),
      {
        timeout: 3000,
      },
    );
    expect(screen.queryByRole("separator", { name: "Resize left sidebar" })).toBeInTheDocument();
  });

  it("opens the recents drawer from the right edge and fills it", async () => {
    media(false);
    mount();
    await userEvent.click(screen.getByRole("button", { name: "toggle right" }));
    const collapse = await screen.findByRole("button", { name: "Collapse sidebar" });
    const drawer = collapse.parentElement as HTMLElement;
    expect(drawer.querySelector("[data-fill]")).not.toBeNull();
    await userEvent.click(collapse);
    await waitFor(
      () => expect(screen.queryByRole("button", { name: "Collapse sidebar" })).not.toBeInTheDocument(),
      {
        timeout: 3000,
      },
    );
  });
});

describe("drawer motion", () => {
  it("plants the screen edge and stretches from it on overshoot", () => {
    expect(drawerMotionStyle(0, "left", false).transform).toBe("translate3d(-100%, 0, 0) scaleX(1)");
    expect(drawerMotionStyle(1, "left", false).transform).toBe("translate3d(0%, 0, 0) scaleX(1)");
    expect(drawerMotionStyle(1.05, "right", true)).toMatchObject({
      transform: "translate3d(0%, 0, 0) scaleX(1.05)",
      transformOrigin: "right center",
      transition: "none",
    });
    // Closing past zero stays off screen and does not stretch.
    expect(drawerMotionStyle(-0.05, "left", false).transform).toBe("translate3d(-100%, 0, 0) scaleX(1)");
  });
});

describe("swipes", () => {
  beforeEach(() => {
    window.localStorage.clear();
    media(false);
  });

  const touch = (type: string, x: number, y: number) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, { touches: type === "touchend" ? [] : [{ clientX: x, clientY: y }] });
    act(() => {
      window.dispatchEvent(event);
    });
  };

  it("opens the left drawer with a rightward swipe and ignores a vertical scroll", async () => {
    mount();
    touch("touchstart", 100, 300);
    touch("touchmove", 100, 360);
    touch("touchmove", 102, 420);
    touch("touchend", 102, 420);
    expect(screen.queryByRole("button", { name: "Collapse sidebar" })).not.toBeInTheDocument();
    touch("touchstart", 40, 300);
    touch("touchmove", 120, 304);
    touch("touchmove", 260, 306);
    touch("touchend", 260, 306);
    expect(
      await screen.findByRole("button", { name: "Collapse sidebar" }, { timeout: 3000 }),
    ).toBeInTheDocument();
  });

  it("opens the right drawer with a leftward swipe", async () => {
    mount();
    touch("touchstart", 300, 300);
    touch("touchmove", 220, 304);
    touch("touchmove", 60, 306);
    touch("touchend", 60, 306);
    const collapse = await screen.findByRole("button", { name: "Collapse sidebar" }, { timeout: 3000 });
    expect(collapse.parentElement?.querySelector("[data-fill]")).not.toBeNull();
  });
});
