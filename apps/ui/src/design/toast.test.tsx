import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearToasts, Toaster, toast } from "./toast";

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

  it("leaves on its own, except errors", () => {
    vi.useFakeTimers();
    render(<Toaster />);
    act(() => void toast("Archived"));
    act(() => void toast({ title: "Couldn't save", tone: "error" }));
    act(() => vi.advanceTimersByTime(5000));
    expect(screen.queryByText("Archived")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't save");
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
