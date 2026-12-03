import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useShellHotkeys } from "./useHotkeys";

afterEach(() => vi.unstubAllGlobals());

it("preserves browser keys and nonempty drafts, handles empty fields, and respects component consumption", () => {
  const nextJob = vi.fn();
  const space1 = vi.fn();
  function Page() {
    useShellHotkeys({ nextJob, space1 });
    return <textarea aria-label="Message" />;
  }
  render(<Page />);
  const input = screen.getByRole("textbox");
  fireEvent.keyDown(window, { key: "1", ctrlKey: true });
  fireEvent.keyDown(input, { key: "]", ctrlKey: true });
  expect(space1).not.toHaveBeenCalled();
  expect(nextJob).not.toHaveBeenCalled();
  vi.stubGlobal("__TAURI__", { core: { invoke: vi.fn() }, event: { listen: vi.fn() } });
  fireEvent.change(input, { target: { value: "draft" } });
  fireEvent.keyDown(input, { key: "]", ctrlKey: true });
  expect(nextJob).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "" } });
  fireEvent.keyDown(input, { key: "]", ctrlKey: true });
  expect(nextJob).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(input, { key: "1", ctrlKey: true });
  expect(space1).toHaveBeenCalledTimes(1);
  const consumed = new KeyboardEvent("keydown", { key: "]", ctrlKey: true, cancelable: true });
  consumed.preventDefault();
  window.dispatchEvent(consumed);
  expect(nextJob).toHaveBeenCalledTimes(1);
});
