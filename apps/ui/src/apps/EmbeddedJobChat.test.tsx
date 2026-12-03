import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError, type JobEvent } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import { makeJob, marketing, sam } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { EmbeddedJobChat } from "./EmbeddedJobChat";

const person = { type: "person", id: sam.id } as const;
const at = (i: number) => ({
  jobId: "job_1",
  spaceId: marketing.id,
  seq: i + 1,
  id: `evt_${i}`,
  at: "2026-10-20T09:00:00.000Z",
});
const events = [
  { kind: "job.created", data: { harness: "pi", createdBy: person } },
  { kind: "turn.started", turnId: "t1", data: { by: person, messageId: "u1" } },
  { kind: "message.user", turnId: "t1", data: { messageId: "u1", text: "Summarise Dune", attachments: [] } },
  {
    kind: "approval.requested",
    turnId: "t1",
    data: {
      approvalId: "ap1",
      title: "Save the summary",
      detail: "add_summary",
      options: [
        { id: "o1", label: "Allow once", kind: "allow_once" },
        { id: "o2", label: "Deny", kind: "reject_once" },
      ],
    },
  },
].map((e, i) => ({ ...e, ...at(i) }) as JobEvent);

function chat(opts: { readOnly?: boolean; compact?: boolean; archived?: boolean; gone?: boolean } = {}) {
  const send = vi.fn(() => ({ delivered: "steer" }));
  const rendered = renderPage(
    <div style={{ height: 480 }}>
      <EmbeddedJobChat
        spaceId={marketing.id}
        jobId="job_1"
        readOnly={opts.readOnly ?? false}
        compact={opts.compact ?? false}
      />
    </div>,
    {
      me: { id: sam.id, role: "member" },
      tools: {
        "spaces.list": () => ({ items: [marketing] }),
        "jobs.get": () =>
          opts.gone
            ? new ApiError("not_found", "No such job.")
            : {
                job: makeJob({
                  id: "job_1",
                  title: "Summary: Dune",
                  ownerId: sam.id,
                  createdBy: person,
                  status: "waiting",
                  origin: { kind: "app", appId: "app_01jtestaaaaaaaaaaaaaaaaaaa" },
                  archivedAt: opts.archived ? "2026-10-21T09:00:00.000Z" : null,
                }),
                events,
                more: false,
              },
        "harnesses.list": () => ({
          items: [
            {
              id: "pi",
              label: "pi",
              permissionModes: [{ id: "approve", label: "Ask first", description: "Asks before acting." }],
              permissionMode: "approve",
              capabilities: {
                rewind: true,
                steering: true,
                compaction: true,
                modelSwitch: true,
                images: true,
              },
            },
          ],
        }),
        "jobs.list": () => ({ items: [], next: null }),
        "jobs.send": send,
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
      },
    },
  );
  return { ...rendered, send };
}

describe("a job's chat embedded in an app", () => {
  it("shows the job's title, transcript, approvals and message box, and sends what the person writes", async () => {
    const { send } = chat();
    expect(await screen.findByText("Summarise Dune")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Summary: Dune" })).toBeInTheDocument();
    // In the message box's place (ticket #63), and only there.
    expect(screen.getAllByRole("button", { name: "Allow once" })).toHaveLength(1);
    const request = screen.getByRole("region", { name: "Save the summary" });
    expect(within(request).getByRole("button", { name: "Allow once" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Message pi" })).not.toBeInTheDocument();
    // Replying instead brings the box back, with a reminder of what still waits.
    await userEvent.click(within(request).getByRole("button", { name: "Reply instead" }));
    expect(screen.getByText("pi is waiting on your permission request")).toBeInTheDocument();
    const box = screen.getByRole("textbox", { name: "Message pi" });
    // It scrolls by itself, inside the app's box, not the page.
    expect(box.closest("[data-job-embed]")?.querySelector("[data-transcript-scroller]")).not.toBeNull();
    await userEvent.type(box, "Make it shorter{Enter}");
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: "job_1",
          message: expect.objectContaining({ text: "Make it shorter" }),
        }),
        expect.anything(),
      ),
    );
  });

  it("read-only, has no message box and answers nothing", async () => {
    chat({ readOnly: true });
    expect(await screen.findByText("Summarise Dune")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
  });

  it("compact, leaves out the header but keeps the message box", async () => {
    chat({ compact: true });
    expect(await screen.findByText("Summarise Dune")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Summary: Dune" })).not.toBeInTheDocument();
    expect(document.querySelector('[data-job-embed="compact"]')).not.toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Reply instead" }));
    expect(screen.getByRole("textbox", { name: "Message pi" })).toBeInTheDocument();
  });

  it("shows an archived job read-only, and says so", async () => {
    chat({ archived: true });
    expect(await screen.findByText(/This job is archived/)).toBeInTheDocument();
    expect(screen.getByText("Summarise Dune")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("says quietly that a deleted job isn't there, without an error", async () => {
    chat({ gone: true });
    expect(await screen.findByText("This job isn't available any more.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
