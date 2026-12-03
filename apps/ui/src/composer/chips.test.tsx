import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { type PendingAttachment, PendingAttachmentsBar, PendingPastesBar } from "./PendingChips";

const att = (over: Partial<PendingAttachment> & { name: string }): PendingAttachment => ({
  id: over.id ?? over.name,
  file: new File(["x"], over.name, { type: over.name.endsWith(".png") ? "image/png" : "application/pdf" }),
  status: over.status ?? "ready",
  error: over.error,
  previewUrl: over.previewUrl,
});

describe("pending attachments", () => {
  it("shows images as previews and files as chips, each removable", async () => {
    const onRemove = vi.fn();
    render(
      <PendingAttachmentsBar
        attachments={[att({ name: "a.png", previewUrl: "blob:x" }), att({ name: "b.pdf" })]}
        onRemove={onRemove}
      />,
    );
    expect(screen.getByRole("list", { name: "Image attachments" })).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "File attachments" })).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole("button", { name: "Remove b.pdf" })[0] as HTMLElement);
    expect(onRemove).toHaveBeenCalledWith("b.pdf");
  });

  it("marks an upload in progress and offers Retry on a failure, with the reason", async () => {
    const onRetry = vi.fn();
    render(
      <PendingAttachmentsBar
        attachments={[
          att({ name: "c.pdf", status: "uploading" }),
          att({ name: "d.pdf", status: "failed", error: "Too big" }),
        ]}
        onRemove={() => {}}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByRole("progressbar", { name: "Uploading" })).toBeInTheDocument();
    expect(screen.getByTitle("Too big")).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole("button", { name: /Retry/ })[0] as HTMLElement);
    expect(onRetry).toHaveBeenCalledWith("d.pdf");
  });
});

describe("pasted text chips", () => {
  it("expands to the full text and removes", async () => {
    const onRemove = vi.fn();
    render(
      <PendingPastesBar
        pastes={[{ id: "p", text: "first\nsecond", labelIndex: 1, createdAt: 0 }]}
        onRemove={onRemove}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Show full Pasted text 1" }));
    expect(screen.getByText(/second/, { selector: "pre" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Remove Pasted text 1" }));
    expect(onRemove).toHaveBeenCalledWith("p");
  });
});
