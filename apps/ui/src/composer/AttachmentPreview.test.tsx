import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { localPreviewKind } from "./AttachmentPreview";
import { type PendingAttachment, PendingAttachmentsBar } from "./PendingChips";

const pending = (file: File, over: Partial<Omit<PendingAttachment, "file">> = {}): PendingAttachment => ({
  id: file.name,
  file,
  status: "ready",
  ...over,
});

const png = () => new File(["x"], "chart.png", { type: "image/png" });
const pdf = () => new File(["%PDF-1.4"], "brief.pdf", { type: "application/pdf" });
const notes = () => new File(["# Launch notes\n\nShip on Friday."], "notes.md", { type: "text/markdown" });
const archive = () => new File([new Uint8Array(2048)], "bundle.zip", { type: "application/zip" });

function bar(attachments: PendingAttachment[], o: { onPreviewClosed?: () => void } = {}) {
  const onRemove = vi.fn();
  render(<PendingAttachmentsBar attachments={attachments} onRemove={onRemove} {...o} />);
  return { onRemove };
}

const dialog = () => screen.getByRole("dialog");

describe("previewing an attachment before it is sent", () => {
  it("knows a picture by its type even without a telling name", () => {
    expect(localPreviewKind({ name: "clipboard", type: "image/png" })).toBe("image");
    expect(localPreviewKind({ name: "brief.pdf", type: "" })).toBe("pdf");
    expect(localPreviewKind({ name: "bundle.zip", type: "application/zip" })).toBeNull();
  });

  it("opens an image from its thumbnail, from the person's own copy", async () => {
    bar([pending(png(), { previewUrl: "blob:thumb" })]);
    await userEvent.click(screen.getByRole("button", { name: "Preview chart.png" }));
    expect(within(dialog()).getByRole("heading", { name: "Preview chart.png" })).toBeInTheDocument();
    const img = await within(dialog()).findByRole("img", { name: "chart.png" });
    expect(img.getAttribute("src")).toMatch(/^blob:/);
  });

  it("opens a PDF from its chip's name, unsandboxed because its type is set by the page", async () => {
    bar([pending(pdf())]);
    await userEvent.click(screen.getByRole("button", { name: "Preview brief.pdf" }));
    const frame = await within(dialog()).findByTitle("Preview brief.pdf");
    expect(frame.tagName).toBe("IFRAME");
    expect(frame.getAttribute("src")).toMatch(/^blob:/);
    expect(frame.hasAttribute("sandbox")).toBe(false);
  });

  it("shows a text file's contents, even while it is still uploading", async () => {
    bar([pending(notes(), { status: "uploading" })]);
    await userEvent.click(screen.getByRole("button", { name: "Preview notes.md" }));
    expect(await within(dialog()).findByText("Ship on Friday.")).toBeInTheDocument();
  });

  it("says when a file can't be previewed, with its name, size and type", async () => {
    bar([pending(archive())]);
    await userEvent.click(screen.getByRole("button", { name: "Preview bundle.zip" }));
    const d = dialog();
    expect(within(d).getByText("No preview available")).toBeInTheDocument();
    expect(within(d).getAllByText("bundle.zip").length).toBeGreaterThan(0);
    expect(within(d).getByText("2.05 KB")).toBeInTheDocument();
    expect(within(d).getByText("application/zip")).toBeInTheDocument();
  });

  it("removes with Remove and never opens the preview", async () => {
    const { onRemove } = bar([pending(png(), { previewUrl: "blob:thumb" }), pending(pdf())]);
    for (const button of screen.getAllByRole("button", { name: "Remove brief.pdf" })) {
      await userEvent.click(button);
    }
    expect(onRemove).toHaveBeenCalledWith("brief.pdf");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("moves between attachments with the arrow keys and the footer's buttons", async () => {
    bar([pending(png(), { previewUrl: "blob:thumb" }), pending(pdf()), pending(archive())]);
    await userEvent.click(screen.getByRole("button", { name: "Preview brief.pdf" }));
    expect(within(dialog()).getByText("2 of 3")).toBeInTheDocument();
    await userEvent.keyboard("{ArrowRight}");
    expect(within(dialog()).getByRole("heading", { name: "Preview bundle.zip" })).toBeInTheDocument();
    expect(within(dialog()).getByRole("button", { name: "Next attachment" })).toBeDisabled();
    await userEvent.click(within(dialog()).getByRole("button", { name: "Previous attachment" }));
    await userEvent.keyboard("{ArrowLeft}");
    expect(within(dialog()).getByRole("heading", { name: "Preview chart.png" })).toBeInTheDocument();
    expect(within(dialog()).getByText("1 of 3")).toBeInTheDocument();
  });

  it("closes on Escape and hands focus back, keeping every attachment", async () => {
    const onPreviewClosed = vi.fn();
    const { onRemove } = bar([pending(png(), { previewUrl: "blob:thumb" }), pending(notes())], {
      onPreviewClosed,
    });
    const chip = screen.getByRole("button", { name: "Preview notes.md" });
    chip.focus();
    await userEvent.keyboard("{Enter}");
    expect(dialog()).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(onPreviewClosed).toHaveBeenCalled());
    expect(onRemove).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Preview chart.png" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview notes.md" })).toBeInTheDocument();
  });

  it("closes with its Close button too", async () => {
    const onPreviewClosed = vi.fn();
    const { onRemove } = bar([pending(pdf())], { onPreviewClosed });
    await userEvent.click(screen.getByRole("button", { name: "Preview brief.pdf" }));
    await userEvent.click(within(dialog()).getByRole("button", { name: "Close preview" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(onPreviewClosed).toHaveBeenCalled());
    expect(onRemove).not.toHaveBeenCalled();
  });
});
