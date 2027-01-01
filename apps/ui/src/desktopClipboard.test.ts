import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { desktopClipboard } from "./desktopClipboard";

function setup() {
  const image = document.createElement("img");
  image.tabIndex = 0;
  document.body.append(image);
  image.focus();
  const send = vi.fn();
  const clip = desktopClipboard(image, send);
  const writeText = vi.fn(async (_text: string) => {});
  const readText = vi.fn(async () => "fallback");
  vi.stubGlobal("navigator", { clipboard: { writeText, readText } });
  const key = (key: string) => clip.key(new KeyboardEvent("keydown", { metaKey: true, key }));
  return { clip, send, key, writeText, readText, image };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
});

it("prefers native paste, preserves multiline text and avoids duplicate reads", () => {
  vi.useFakeTimers();
  const { clip, send, key, readText } = setup();
  const paste = () => fireEvent.paste(document, { clipboardData: { getData: () => "alpha\nβ 👋" } });
  paste();
  expect(send).not.toHaveBeenCalled();
  clip.control(true);
  expect(key("v")).toBe(true);
  paste();
  vi.advanceTimersByTime(500);
  expect(send).toHaveBeenCalledExactlyOnceWith({ action: "paste", text: "alpha\nβ 👋", plain: false, id: 1 });
  expect(readText).not.toHaveBeenCalled();
  clip.close();
});

it("uses a clipboard read only if native paste didn't fire", async () => {
  vi.useFakeTimers();
  const { clip, send, key } = setup();
  clip.control(true);
  key("v");
  await vi.advanceTimersByTimeAsync(200);
  expect(send).toHaveBeenCalledExactlyOnceWith({ action: "paste", text: "fallback", plain: false, id: 1 });
  key("v");
  clip.control(false);
  await vi.advanceTimersByTimeAsync(200);
  expect(send).toHaveBeenCalledTimes(1);
  clip.close();
});

it("only writes a matching remote selection while in control", async () => {
  const { clip, send, key, writeText, image } = setup();
  expect(key("c")).toBe(false);
  clip.control(true);
  key("c");
  expect(send).toHaveBeenCalledExactlyOnceWith({ action: "copy", id: 1, terminalCopy: true });
  clip.receive({ id: 2, status: "copied", text: "unsolicited" });
  clip.receive({ id: 1, status: "copied", text: "selected" });
  await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith("selected"));
  key("x");
  image.blur();
  clip.receive({ id: 2, status: "copied", text: "late" });
  await Promise.resolve();
  expect(writeText).toHaveBeenCalledTimes(1);
  clip.close();
});

it("pastes from the toolbar only with control and restores focus to the display", async () => {
  const { clip, image, readText, send } = setup();
  await clip.pasteFromDevice();
  expect(readText).not.toHaveBeenCalled();
  clip.control(true);
  image.blur();
  await clip.pasteFromDevice();
  expect(image).toHaveFocus();
  expect(send).toHaveBeenCalledExactlyOnceWith({ action: "paste", text: "fallback", plain: false, id: 1 });
  clip.close();
});
