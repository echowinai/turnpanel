import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearToasts, DEFAULT_TOAST_DURATION_MS, Toaster, toast } from "./toast";

afterEach(() => {
  clearToasts();
  vi.useRealTimers();
});

describe("toasts", () => {
  it("shows a message and removes it when dismissed", async () => {
    render(<Toaster />);
    act(() => void toast("Link copied"));
    expect(screen.getByRole("status")).toHaveTextContent("Link copied");
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Link copied")).toBeNull();
  });

  it("auto-dismisses after 10 seconds by default across tones and actions", () => {
    vi.useFakeTimers();
    render(<Toaster />);
    act(() => void toast("Archived"));
    act(
      () =>
        void toast({
          title: "A job needs your approval",
          tone: "warning",
          action: { label: "Open", run: vi.fn() },
        }),
    );
    act(() => void toast({ title: "Couldn't save", tone: "error" }));

    act(() => vi.advanceTimersByTime(DEFAULT_TOAST_DURATION_MS - 1));
    expect(screen.getByText("Archived")).toBeInTheDocument();
    expect(screen.getByText("A job needs your approval")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't save");

    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByText("Archived")).toBeNull();
    expect(screen.queryByText("A job needs your approval")).toBeNull();
    expect(screen.queryByText("Couldn't save")).toBeNull();
  });

  it("keeps a toast until dismissed when duration is 0", () => {
    vi.useFakeTimers();
    render(<Toaster />);
    act(() => void toast({ title: "TurnPanel has been updated", duration: 0 }));
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByRole("status")).toHaveTextContent("TurnPanel has been updated");
  });

  it("pauses auto-dismiss while hovered and resumes with remaining time", () => {
    vi.useFakeTimers();
    render(<Toaster />);
    act(() => void toast({ title: "A job has a question for you", tone: "warning" }));

    const card = screen.getByRole("status");
    act(() => vi.advanceTimersByTime(4_000));
    fireEvent.mouseEnter(card);
    expect(card).toHaveAttribute("data-paused", "true");

    act(() => vi.advanceTimersByTime(20_000));
    expect(screen.getByText("A job has a question for you")).toBeInTheDocument();

    fireEvent.mouseLeave(card);
    expect(card).toHaveAttribute("data-paused", "false");

    act(() => vi.advanceTimersByTime(5_999));
    expect(screen.getByText("A job has a question for you")).toBeInTheDocument();

    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByText("A job has a question for you")).toBeNull();
  });

  it("runs an action and closes", async () => {
    const run = vi.fn();
    render(<Toaster />);
    act(() => void toast({ title: "Archived", action: { label: "Undo", run } }));
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(run).toHaveBeenCalled();
    expect(screen.queryByText("Archived")).toBeNull();
  });
});
