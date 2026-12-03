import { act, render, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useWindowedRows } from "./windowed";

const items = (n: number) => Array.from({ length: n }, (_, i) => i);

describe("useWindowedRows", () => {
  it("shows one page, counts what is left, and adds a page on request", () => {
    const { result } = renderHook(() => useWindowedRows(items(75), { pageSize: 30 }));
    expect(result.current.rows).toHaveLength(30);
    expect(result.current.remaining).toBe(45);
    expect(result.current.hasMore).toBe(true);
    act(() => result.current.showMore());
    expect(result.current.rows).toHaveLength(60);
    act(() => result.current.showMore());
    expect(result.current.rows).toHaveLength(75);
    expect(result.current.hasMore).toBe(false);
  });

  it("widens the window so the open job is never behind the fold", () => {
    const { result } = renderHook(() => useWindowedRows(items(100), { pageSize: 30, ensureIndex: 64 }));
    expect(result.current.rows.length).toBeGreaterThanOrEqual(65);
  });

  it("starts over when the space changes", () => {
    const { result, rerender } = renderHook(
      ({ key }) => useWindowedRows(items(100), { pageSize: 30, resetKey: key }),
      {
        initialProps: { key: "a" },
      },
    );
    act(() => result.current.showMore());
    expect(result.current.rows).toHaveLength(60);
    rerender({ key: "b" });
    expect(result.current.rows).toHaveLength(30);
  });

  it("puts a region back where it was scrolled when it mounts again", () => {
    function Probe({ show }: { show: boolean }) {
      const rows = useWindowedRows(items(10));
      return show ? <section ref={rows.scrollRef} data-testid="region" /> : null;
    }
    const { rerender, getByTestId } = render(<Probe show />);
    const region = getByTestId("region");
    region.scrollTop = 120;
    region.dispatchEvent(new Event("scroll"));
    rerender(<Probe show={false} />);
    rerender(<Probe show />);
    expect(getByTestId("region").scrollTop).toBe(120);
  });

  it("asks the server for its next page once every loaded row is shown, and shows the rows as they land", () => {
    const fetchNext = vi.fn();
    const { result, rerender } = renderHook(
      ({ n, fetching }) =>
        useWindowedRows(items(n), { pageSize: 30, more: { hasNext: true, fetching, fetchNext } }),
      { initialProps: { n: 50, fetching: false } },
    );
    act(() => result.current.showMore());
    expect(result.current.rows).toHaveLength(50);
    expect(fetchNext).not.toHaveBeenCalled();
    // Every loaded row is out, but the server has more: the window still has more and the next ask fetches.
    expect(result.current.hasMore).toBe(true);
    expect(result.current.remaining).toBe(0);
    act(() => result.current.showMore());
    expect(fetchNext).toHaveBeenCalledTimes(1);
    rerender({ n: 50, fetching: true });
    expect(result.current.loading).toBe(true);
    rerender({ n: 100, fetching: false });
    expect(result.current.rows.length).toBeGreaterThan(50);
  });
});
