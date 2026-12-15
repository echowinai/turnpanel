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

  it("says a job its person's Director started, beside the owner", () => {
    renderPage(
      <JobToolbar
        job={{ ...job, origin: { kind: "director", directorJobId: "job_director" } }}
        snapshot={new TranscriptStore().getSnapshot()}
        harnessId="claude-code"
        harness={harness}
        owner={{ id: "usr_sam", name: "Sam Rivera", you: true }}
        personId="usr_sam"
      />,
    );
    expect(screen.getByText("Started by Director")).toBeInTheDocument();
    cleanup();
    renderPage(
      <JobToolbar
        job={job}
        snapshot={new TranscriptStore().getSnapshot()}
        harnessId="claude-code"
        harness={harness}
        owner={{ id: "usr_sam", name: "Sam Rivera", you: true }}
        personId="usr_sam"
      />,
    );
    expect(screen.queryByText("Started by Director")).toBeNull();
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

  describe("changing the job from its pills (ticket #226)", () => {
    const modes = [
      { id: "default", label: "Ask first", description: "Asks before acting." },
      { id: "acceptEdits", label: "Accept edits", description: "Edits files without asking." },
      { id: "bypass", label: "Always allow", description: "Runs everything without asking.", risk: "high" },
    ];
    const withModes = { ...harness, permissionModes: modes } as unknown as HarnessInfo;
    const accountItem = (
      id: string,
      name: string | null,
      accountLabel: string,
      active: boolean,
      position: number,
    ) => ({
      id,
      name,
      accountLabel,
      active,
      rotation: true,
      position,
      limitedUntil: null,
      billsExtra: false,
      signedInAt: null,
    });

    it("changes the permission mode from its pill, with the same note and confirmation as the composer", async () => {
      const onChange = vi.fn();
      renderPage(
        <JobToolbar
          job={{ ...job, id: "job_pill_mode" }}
          snapshot={new TranscriptStore().getSnapshot()}
          harnessId="claude-code"
          harness={withModes}
          owner={{ id: "usr_sam", name: "Sam Rivera", you: true }}
          personId="usr_sam"
          permission={{ onChange, note: "Applies from the next turn." }}
        />,
      );
      const pill = screen.getByRole("button", { name: "Permission mode: Accept edits" });
      expect(pill).toHaveAttribute("title", "Permission mode: Accept edits. Edits files without asking.");
      await userEvent.click(pill);
      expect(await screen.findByRole("option", { name: /Accept edits/ })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(screen.getByText("Asks before acting.")).toBeInTheDocument();
      expect(screen.getByText("Applies from the next turn.")).toBeInTheDocument();
      expect(
        screen.getByText(/the agent runs commands and edits files without asking you/),
      ).toBeInTheDocument();
      await userEvent.click(screen.getByRole("option", { name: /Ask first/ }));
      expect(onChange).toHaveBeenCalledWith("default");
      expect(screen.queryByRole("listbox", { name: "Permissions" })).toBeNull();

      // A mode that acts without asking asks first, as it does in the composer.
      await userEvent.click(pill);
      await userEvent.click(await screen.findByRole("option", { name: /Always allow/ }));
      expect(onChange).toHaveBeenCalledTimes(1);
      const dialog = await screen.findByRole("dialog", { name: "Let the harness act without asking?" });
      await userEvent.click(within(dialog).getByRole("button", { name: "Use this mode" }));
      expect(onChange).toHaveBeenLastCalledWith("bypass");
    });

    it("leaves the mode, account and harness pills plain when they can't be changed", () => {
      renderPage(
        <JobToolbar
          job={job}
          snapshot={new TranscriptStore().getSnapshot()}
          harnessId="claude-code"
          harness={withModes}
          owner={{ id: "usr_sam", name: "Sam Rivera", you: true }}
          personId="usr_sam"
          permission={{ locked: "Only the person who started this job can change it." }}
        />,
      );
      const bar = within(screen.getByRole("region", { name: "Job details" }));
      expect(bar.queryByRole("button", { name: /Permission mode/ })).toBeNull();
      expect(bar.getByText("Accept edits")).toBeInTheDocument();
      expect(bar.queryByRole("button", { name: /Account/ })).toBeNull();
      expect(bar.queryByRole("button", { name: /switch harness/ })).toBeNull();
    });

    it("switches between your accounts with the harness from the account pill", async () => {
      const onSwitch = vi.fn();
      renderPage(
        <JobToolbar
          job={job}
          snapshot={new TranscriptStore().getSnapshot()}
          harnessId="claude-code"
          harness={harness}
          owner={{ id: "usr_sam", name: "Sam Rivera", you: true }}
          personId="usr_sam"
          accounts={{
            items: [
              accountItem("acc_work", "Work", "sam@example.org", true, 0),
              accountItem("acc_home", null, "sam.rivera@example.net", false, 1),
            ],
            onSwitch,
            busy: false,
          }}
        />,
      );
      await userEvent.click(screen.getByRole("button", { name: "Account: sam@example.org" }));
      const list = await screen.findByRole("list", { name: "Your Claude Code accounts" });
      expect(within(list).getByRole("button", { name: "Work, in use" })).toBeInTheDocument();
      expect(screen.getByText(/new jobs at once, this one when Claude Code/)).toBeInTheDocument();
      await userEvent.click(within(list).getByRole("button", { name: "Use sam.rivera@example.net" }));
      expect(onSwitch).toHaveBeenCalledWith("acc_home");
    });

    it("shows the whole folder, copies it and opens it in Files from the folder pill", async () => {
      const onOpen = vi.fn();
      renderPage(
        <JobToolbar
          job={job}
          snapshot={new TranscriptStore().getSnapshot()}
          harnessId="claude-code"
          harness={harness}
          owner={undefined}
          personId="usr_sam"
          onOpenFolder={onOpen}
        />,
      );
      const pill = screen.getByRole("button", { name: "Folder: /work/notes" });
      expect(pill).toHaveAttribute("title", "Folder: /work/notes");
      await userEvent.click(pill);
      expect(
        await screen.findByText("A job keeps the folder it started in. Start a new job to work in another."),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Copy path" })).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Open in Files" }));
      expect(onOpen).toHaveBeenCalled();
    });

    it("on a phone, opens the permission menu from the shield as a bottom sheet", async () => {
      vi.stubGlobal("matchMedia", (query: string) => ({
        matches: query.includes("max-width"),
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }));
      try {
        const onChange = vi.fn();
        renderPage(
          <JobToolbar
            job={job}
            snapshot={snapshotWithTurns()}
            harnessId="claude-code"
            harness={withModes}
            owner={{ id: "usr_sam", name: "Sam Rivera", you: true }}
            personId="usr_sam"
            permission={{ onChange }}
            compact
          />,
        );
        await userEvent.click(screen.getByRole("button", { name: "Permission mode: Accept edits" }));
        const sheet = await screen.findByRole("dialog", { name: "Permission mode" });
        await userEvent.click(within(sheet).getByRole("option", { name: /Ask first/ }));
        expect(onChange).toHaveBeenCalledWith("default");
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });
});
