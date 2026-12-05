import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Job } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import type { HarnessInfo } from "../harnesses/harness";
import { renderPage } from "../testing/harness";
import { JobStats, JobToolbar } from "./JobToolbar";
import { TranscriptStore } from "./transcript";

const job: Job = {
  id: "job_1",
  spaceId: "spc_1",
  title: "Tidy the release notes",
  harness: "claude-code",
  model: "claude-sonnet-5-5",
  modelOptions: { effort: "high", fast: true },
  ownerId: "usr_sam",
  createdBy: { type: "person", id: "usr_sam" },
  status: "idle",
  parentJobId: null,
  workdir: "/work/notes",
  permissionMode: "acceptEdits",
  lastSeq: 0,
  archivedAt: null,
  createdAt: "2026-10-27T10:00:00Z",
  updatedAt: "2026-10-27T10:05:00Z",
};

const harness = {
  id: "claude-code",
  label: "Claude Code",
  loginFlow: "copy_code",
  permissionModes: [{ id: "acceptEdits", label: "Accept edits", description: "Edits files without asking." }],
  logins: [{ personId: "usr_sam", state: "signed_in", accountLabel: "sam@example.org", checkedAt: null }],
} as unknown as HarnessInfo;

function snapshotWithTurns() {
  const store = new TranscriptStore();
  return {
    ...store.getSnapshot(),
    turns: {
      t1: {
        startedAt: "2026-10-27T10:00:00Z",
        endedAt: "2026-10-27T10:01:30Z",
        outputTokens: 900,
        costUsd: 0.1,
      },
      t2: {
        startedAt: "2026-10-27T10:02:00Z",
        endedAt: "2026-10-27T10:02:30Z",
        outputTokens: 300,
        costUsd: 0.02,
      },
    },
    usage: { inputTokens: 12_400, outputTokens: 1200, cachedInputTokens: 8000, costUsd: 0.12 },
  };
}

describe("the job toolbar", () => {
  it("on a phone, keeps to one line: the model, anything that needs you, and the stats", async () => {
    const signIn = vi.fn();
    renderPage(
      <JobToolbar
        job={job}
        snapshot={snapshotWithTurns()}
        harnessId="claude-code"
        harness={
          {
            ...harness,
            permissionModes: [
              { id: "acceptEdits", label: "Accept edits", description: "No asking.", risk: "high" },
            ],
            logins: [{ personId: "usr_sam", state: "signed_out", checkedAt: null }],
          } as unknown as HarnessInfo
        }
        owner={{ id: "usr_sam", name: "Sam Rivera", you: true }}
        personId="usr_sam"
        onSignIn={signIn}
        compact
      />,
    );
    const bar = within(screen.getByRole("region", { name: "Job details" }));
    expect(bar.getByText("claude-sonnet-5-5")).toBeInTheDocument();
    expect(bar.getByText("2 turns · 2m 0s · 14k tok · $0.12")).toBeInTheDocument();
    expect(bar.getByLabelText("Permission mode: Accept edits")).toBeInTheDocument();
    // Who owns it and the folder are left to the wide form.
    expect(bar.queryByText("/work/notes")).toBeNull();
    expect(bar.queryByText("Signed out")).toBeNull();
    await userEvent.click(bar.getByRole("button", { name: "Sign in" }));
    expect(signIn).toHaveBeenCalled();
  });

  it("shows the harness, model and options, your account, the mode and the folder, with the stats beside the title", () => {
    const snapshot = snapshotWithTurns();
    renderPage(
      <>
        <JobStats snapshot={snapshot} harnessId="claude-code" />
        <JobToolbar
          job={job}
          snapshot={snapshot}
          harnessId="claude-code"
          harness={harness}
          owner={{ id: "usr_sam", name: "Sam Rivera", you: true }}
          personId="usr_sam"
        />
      </>,
    );
    const bar = within(screen.getByRole("region", { name: "Job details" }));
    expect(bar.getByText("Claude Code")).toBeInTheDocument();
    expect(bar.getByText("claude-sonnet-5-5")).toBeInTheDocument();
    expect(bar.getByText("high · fast")).toBeInTheDocument();
    expect(bar.getByText("sam@example.org")).toBeInTheDocument();
    expect(bar.getByText("Accept edits")).toBeInTheDocument();
    expect(bar.getByText("/work/notes")).toBeInTheDocument();
    expect(bar.queryByText("2 turns")).not.toBeInTheDocument();
    expect(screen.getByText("2 turns")).toBeInTheDocument();
    expect(screen.getByText("2m 0s")).toBeInTheDocument();
    expect(screen.getByText("14k tok")).toHaveAttribute(
      "title",
      expect.stringContaining("12400 in, 1200 out"),
    );
    expect(screen.getByText("$0.12")).toBeInTheDocument();
  });

  it("names the model a job on the harness's default runs on, as the harness reports it", async () => {
    renderPage(
      <JobToolbar
        job={{ ...job, model: null, modelOptions: {} }}
        snapshot={new TranscriptStore().getSnapshot()}
        harnessId="claude-code"
        harness={harness}
        owner={{ id: "usr_sam", name: "Sam Rivera", you: true }}
        personId="usr_sam"
      />,
      {
        tools: {
          "harnesses.models": () => ({
            harness: "claude-code",
            items: [
              { id: "default", label: "Default", isDefault: true, resolvesTo: "Opus 5.5", options: [] },
            ],
            defaultModel: "default",
            source: "reported",
            note: null,
          }),
        },
      },
    );
    expect(await screen.findByText("Opus 5.5")).toBeInTheDocument();
  });

  it("names whose account someone else's job runs on, never the account itself", () => {
    renderPage(
      <JobToolbar
        job={{ ...job, ownerId: "usr_priya" }}
        snapshot={new TranscriptStore().getSnapshot()}
        harnessId="claude-code"
        harness={harness}
        owner={{ id: "usr_priya", name: "Priya Shah" }}
        personId="usr_sam"
      />,
    );
    expect(screen.getByText("Priya's account")).toBeInTheDocument();
    expect(screen.queryByText("sam@example.org")).toBeNull();
    expect(screen.queryByText(/turn/)).toBeNull();
  });

  it("offers a sign-in on your own job when you're signed out of its harness", async () => {
    const onSignIn = vi.fn();
    renderPage(
      <JobToolbar
        job={job}
        snapshot={new TranscriptStore().getSnapshot()}
        harnessId="claude-code"
        harness={{
          ...harness,
          logins: [{ personId: "usr_sam", state: "signed_out", accountLabel: null, checkedAt: null }],
        }}
        owner={{ id: "usr_sam", name: "Sam Rivera", you: true }}
        personId="usr_sam"
        onSignIn={onSignIn}
      />,
    );
    expect(screen.getByText("Signed out")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(onSignIn).toHaveBeenCalled();
  });

  it("switches the job to another harness from the harness pill", async () => {
    const pick = vi.fn();
    const toolbar = (blocked: string | null) => (
      <JobToolbar
        job={job}
        snapshot={snapshotWithTurns()}
        harnessId="claude-code"
        harness={harness}
        owner={undefined}
        personId="usr_sam"
        switchHarness={{ options: [{ id: "codex", label: "Codex" }], blocked, onPick: pick }}
      />
    );
    renderPage(toolbar(null));
    await userEvent.click(screen.getByRole("button", { name: "Claude Code: switch harness" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Codex" }));
    expect(pick).toHaveBeenCalledWith("codex");
    cleanup();

    renderPage(toolbar("Stop the current turn to switch harness."));
    await userEvent.click(screen.getByRole("button", { name: "Claude Code: switch harness" }));
    expect(await screen.findByRole("menuitem", { name: "Codex" })).toHaveAttribute("data-disabled");
    expect(screen.getByText("Stop the current turn to switch harness.")).toBeVisible();
  });
});
