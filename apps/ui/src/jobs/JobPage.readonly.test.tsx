import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { JobEvent } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import { makeJob, marketing, sam } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { JobPage } from "./JobPage";

const PRIYA = "usr_01j000000000000000000priya";
const person = { type: "person", id: PRIYA } as const;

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
  { kind: "message.user", turnId: "t1", data: { messageId: "u1", text: "Plan the launch", attachments: [] } },
  {
    kind: "approval.requested",
    turnId: "t1",
    data: {
      approvalId: "ap1",
      title: "Delete the old folder",
      detail: "rm -rf old",
      options: [
        { id: "o1", label: "Allow once", kind: "allow_once" },
        { id: "o2", label: "Deny", kind: "reject_once" },
      ],
    },
  },
].map((e, i) => ({ ...e, ...at(i) }) as JobEvent);

const finished = [
  ...events.slice(0, 3),
  { kind: "message.assistant", turnId: "t1", data: { messageId: "a1", text: "Here is the plan." } },
  { kind: "turn.ended", turnId: "t1", data: { outcome: "done" } },
].map((e, i) => ({ ...e, ...at(i) }) as JobEvent);

function page(opts: {
  ownerId: string;
  role?: "member" | "admin";
  status?: "idle" | "running";
  transcript?: JobEvent[];
  missing?: { kind: "harness" | "github"; harness?: string; label: string; required: boolean; how: string }[];
}) {
  const fork = vi.fn(() => makeJob({ id: "job_fork", title: "Fork" }));
  const takeOver = vi.fn(() => makeJob({ id: "job_1", title: "Launch plan", ownerId: sam.id }));
  const stop = vi.fn(() => ({ ok: true }));
  const rendered = renderPage(<JobPage />, {
    route: "/spaces/:spaceId/jobs/:jobId",
    path: `/spaces/${marketing.id}/jobs/job_1`,
    me: { id: sam.id, role: opts.role ?? "member" },
    tools: {
      "jobs.get": () => ({
        job: makeJob({
          id: "job_1",
          title: "Launch plan",
          ownerId: opts.ownerId,
          createdBy: { type: "person", id: opts.ownerId },
          status: opts.status ?? "idle",
        }),
        events: opts.transcript ?? events,
        more: false,
      }),
      "harnesses.list": () => ({
        items: [
          {
            id: "pi",
            label: "pi",
            permissionModes: [{ id: "approve", label: "Ask first", description: "Asks before acting." }],
            permissionMode: "approve",
            capabilities: { rewind: true, steering: true, compaction: true, modelSwitch: true, images: true },
          },
        ],
      }),
      "jobs.list": () => ({ items: [], next: null }),
      "people.inSpace": () => ({
        items: [
          { id: sam.id, name: "Sam Rivera", image: null },
          { id: PRIYA, name: "Priya Nair", image: null },
        ],
      }),
      "jobs.fork": fork,
      "jobs.stop": stop,
      "jobs.takeOver": takeOver,
      "jobs.takeOverCheck": () => ({ blocked: null, missing: opts.missing ?? [], running: false }),
      "voice.settings.get": () => ({ settings: {}, effective: {} }),
    },
  });
  return { ...rendered, fork, stop, takeOver };
}

describe("a job someone else started", () => {
  it("is read-only for a member: no composer or answer buttons, a quiet line naming the owner", async () => {
    const { fork } = page({ ownerId: PRIYA });
    expect(await screen.findByText("Plan the launch")).toBeInTheDocument();
    expect(
      await screen.findByText("Priya's job. You can read it; only Priya can reply."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
    expect(screen.getByText("Waiting for Priya to answer.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /waiting for your answer/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();

    // A turn is still running, so it can't be forked yet, and the button says why.
    expect(screen.getByRole("button", { name: "Fork to continue" })).toBeDisabled();
    expect(fork).not.toHaveBeenCalled();
  });

  it("can be forked once its turn has ended, which makes it yours", async () => {
    const { fork } = page({ ownerId: PRIYA, transcript: finished });
    await screen.findByText("Here is the plan.");
    await userEvent.click(await screen.findByRole("button", { name: "Fork to continue" }));
    expect(fork).toHaveBeenCalledWith({ jobId: "job_1" }, expect.anything());
  });

  it("is read-only for a space admin too, who can still stop it while it runs", async () => {
    const { stop } = page({ ownerId: PRIYA, role: "admin", status: "running" });
    expect(
      await screen.findByText("Priya's job. You can read it; only Priya can reply."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(stop).toHaveBeenCalledWith({ jobId: "job_1" }, expect.anything());
  });

  it("keeps the composer and the answer buttons on your own job", async () => {
    page({ ownerId: sam.id });
    // In the composer's place, and only there; the composer is a "Reply instead" away.
    expect(await screen.findAllByRole("button", { name: "Allow once" })).toHaveLength(1);
    expect(document.querySelector("[data-request-panel]")).not.toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Reply instead" }));
    expect(screen.getByRole("textbox")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Fork to continue" })).not.toBeInTheDocument();
  });
});

describe("taking over a job someone else started", () => {
  it("asks first, saying it moves to your own accounts, then takes it over", async () => {
    const { takeOver } = page({ ownerId: PRIYA, transcript: finished });
    await screen.findByText("Here is the plan.");
    await userEvent.click(await screen.findByRole("button", { name: "Take over" }));
    const dialog = await screen.findByRole("dialog", { name: "Take over this job?" });
    expect(dialog).toHaveTextContent("switches to your own accounts");
    expect(dialog).toHaveTextContent("It never uses Priya's again");
    const confirm = within(dialog).getByRole("button", { name: "Take over" });
    await vi.waitFor(() => expect(confirm).toBeEnabled());
    await userEvent.click(confirm);
    await vi.waitFor(() => expect(takeOver).toHaveBeenCalledWith({ jobId: "job_1" }, expect.anything()));
  });

  it("keeps the button off until a sign-in the job needs is connected, and says how", async () => {
    const { takeOver } = page({
      ownerId: PRIYA,
      transcript: finished,
      missing: [
        {
          kind: "harness",
          harness: "pi",
          label: "pi",
          required: true,
          how: "Sign in to pi on your profile.",
        },
      ],
    });
    await screen.findByText("Here is the plan.");
    await userEvent.click(await screen.findByRole("button", { name: "Take over" }));
    const dialog = await screen.findByRole("dialog", { name: "Take over this job?" });
    await vi.waitFor(() => expect(dialog).toHaveTextContent("Connect your account first"));
    expect(dialog).toHaveTextContent("Sign in to pi on your profile.");
    expect(within(dialog).getByRole("button", { name: "Take over" })).toBeDisabled();
    expect(takeOver).not.toHaveBeenCalled();
  });

  it("shows who took it over and when, and gives the new owner the composer", async () => {
    const taken = [
      ...finished,
      {
        kind: "job.owner",
        data: {
          from: PRIYA,
          to: { type: "person", id: sam.id },
          by: { type: "person", id: sam.id },
          fromName: "Priya Nair",
          toName: "Sam Rivera",
        },
      },
    ].map((e, i) => ({ ...e, ...at(i) }) as JobEvent);
    page({ ownerId: PRIYA, transcript: taken });
    expect(
      await screen.findByText(/Taken over by Sam Rivera from Priya Nair\. It runs on Sam Rivera's accounts/),
    ).toBeInTheDocument();
    expect(
      screen
        .getByText(/Taken over by/)
        .closest("p")
        ?.querySelector("time"),
    ).not.toBeNull();
    expect(await screen.findByRole("textbox")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Take over" })).not.toBeInTheDocument();
  });
});
