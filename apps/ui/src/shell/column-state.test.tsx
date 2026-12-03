import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { useSidebarPage } from "../recents/pages";
import { useFrameLayout } from "./frame-layout";
import { personKey } from "./persist";

const SAM = "person_sam";
const KEY = (name: string) => personKey(SAM, name);

beforeEach(() => {
  localStorage.clear();
  window.matchMedia = ((query: string) => ({
    matches: !query.includes("max-width"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

describe("the right column's open state, per space", () => {
  it("restores each space's own state when switching between them", () => {
    const { result, rerender } = renderHook(({ spaceId }) => useFrameLayout(SAM, { spaceId }), {
      initialProps: { spaceId: "space_a" as string | undefined },
    });
    expect(result.current.rightOpen).toBe(true);
    act(() => result.current.toggleRight());
    expect(result.current.rightOpen).toBe(false);

    rerender({ spaceId: "space_b" });
    // space_b has no value of its own yet, so it starts from the last choice.
    expect(result.current.rightOpen).toBe(false);
    act(() => result.current.toggleRight());
    expect(result.current.rightOpen).toBe(true);

    rerender({ spaceId: "space_a" });
    expect(result.current.rightOpen).toBe(false);
    rerender({ spaceId: "space_b" });
    expect(result.current.rightOpen).toBe(true);
  });

  it("starts a space from the existing global value, so nobody's setup is lost", () => {
    localStorage.setItem(KEY("recentsOpen"), "false");
    localStorage.setItem(KEY("sidebarPage"), JSON.stringify("widgets"));
    const { result } = renderHook(() => useFrameLayout(SAM, { spaceId: "space_new" }));
    expect(result.current.rightOpen).toBe(false);
    expect(result.current.page.id).toBe("widgets");
  });

  it("uses the global value outside a space and writes there", () => {
    const { result } = renderHook(() => useFrameLayout(SAM));
    act(() => result.current.toggleRight());
    expect(localStorage.getItem(KEY("recentsOpen"))).toBe("false");
  });

  it("keeps a space's own value over a later global one", () => {
    localStorage.setItem(KEY("recentsOpen.space_a"), "true");
    localStorage.setItem(KEY("recentsOpen"), "false");
    const { result } = renderHook(() => useFrameLayout(SAM, { spaceId: "space_a" }));
    expect(result.current.rightOpen).toBe(true);
  });
});

describe("the current page, per space", () => {
  it("restores each space's page", () => {
    const { result, rerender } = renderHook(({ spaceId }) => useSidebarPage(SAM, spaceId), {
      initialProps: { spaceId: "space_a" as string | undefined },
    });
    act(() => result.current.setId("widgets"));
    expect(result.current.index).toBe(1);

    rerender({ spaceId: "space_b" });
    act(() => result.current.setId("recents"));
    expect(result.current.index).toBe(0);

    rerender({ spaceId: "space_a" });
    expect(result.current.id).toBe("widgets");
    expect(JSON.parse(localStorage.getItem(KEY("sidebarPage.space_a")) ?? "null")).toBe("widgets");
  });

  it("gives the phone pager the space's page index", () => {
    localStorage.setItem(KEY("sidebarPage.space_a"), JSON.stringify("widgets"));
    const { result } = renderHook(() => useFrameLayout(SAM, { spaceId: "space_a" }));
    expect(result.current.page.index).toBe(1);
  });
});
