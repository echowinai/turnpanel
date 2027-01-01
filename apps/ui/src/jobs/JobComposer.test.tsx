import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetComposerDraftsForTests } from "../composer/drafts";
import { makeJob, marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { DirectorVoice } from "../voice/DirectorVoice";
import { JobComposer, runStartedAt } from "./JobComposer";
import { TranscriptStore } from "./transcript";

const harness = {
  id: "pi",
  label: "pi",
  installed: true,
  loginFlow: "none",
  logins: [],
  permissionMode: "approve",
  permissionModes: [
    { id: "approve", label: "Ask first", description: "Asks before running commands." },
    { id: "auto", label: "Automatic", description: "Runs without asking." },
  ],
  capabilities: {
    anyModel: true,
    steering: true,
    compaction: true,
    modelSwitch: true,
    images: true,
    nativeSkills: true,
  },
};

/** A harness that can change its mode in a running job, with a mode that acts without asking. */
const switchable = (when: "now" | "next_turn") =>
  ({
    ...harness,
    permissionModes: [
      ...harness.permissionModes.slice(0, 1),
      { id: "plan", label: "Plan only", description: "Reads and plans; changes nothing." },
      { id: "auto", label: "Automatic", description: "Runs without asking.", risk: "high" },
    ],
    capabilities: { ...harness.capabilities, permissionSwitch: when },
  }) as unknown as typeof harness;

/** Claude Code's list as `harnesses.models` gives it before a job has narrowed it. */
const CLAUDE_MODELS = {
  harness: "claude-code",
  items: [
    { id: "default", label: "Default (recommended)", isDefault: true, options: [] },
    {
      id: "claude-opus-5-5",
      label: "Opus 5.5",
      options: [
        {
          kind: "select",
          id: "effort",
          label: "Effort",
          choices: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
        { kind: "boolean", id: "fastMode", label: "Fast mode", default: false },
      ],
    },
    { id: "claude-sonnet-5-5", label: "Sonnet 5.5", options: [] },
  ],
  defaultModel: "default",
  source: "catalogue",
  note: null,
};

const claudeHarness = {
  ...harness,
  id: "claude-code",
  label: "Claude Code",
  capabilities: { ...harness.capabilities, anyModel: false },
};

function show({
  withVoice = false,
  director = false,
  caps = {},
  turnActive = false,
  role = "owner",
  on = harness,
  model = "custom/qwen3-8b",
  ownerId = "usr_sam",
  voiceOff = false,
}: {
  withVoice?: boolean;
  director?: boolean;
  caps?: Record<string, boolean>;
  turnActive?: boolean;
  role?: "owner" | "member";
  on?: typeof harness;
  model?: string | null;
  ownerId?: string;
  voiceOff?: boolean;
} = {}) {
  const write = vi.fn(() => ({}));
  const send = vi.fn(async () => ({ delivered: "turn" as const }));
  const compact = vi.fn(() => ({ ok: true }));
  const setModel = vi.fn((input: unknown) => ({ ok: true, model: (input as { model: string }).model }));
  const setPermissionMode = vi.fn((input: unknown) => ({
    ok: true,
    permissionMode: (input as { mode: string }).mode,
    applies: "now",
  }));
  const store = new TranscriptStore();
  const composer = (
    <JobComposer
      space={director ? { ...marketing, kind: "director", id: "spc_director" } : marketing}
      jobId="job_1"
      job={makeJob({
        id: "job_1",
        title: "T",
        model,
        permissionMode: "approve",
        workdir: "/work/reports",
        ownerId,
      })}
      harness={{ ...on, capabilities: { ...on.capabilities, ...caps } } as never}
      harnessLabel={on.label}
      snapshot={store.getSnapshot()}
      turnActive={turnActive}
      archived={false}
      canAct
      onSend={send}
      onStop={async () => ({})}
    />
  );
  const view = renderPage(
    withVoice ? <DirectorVoice admin={role === "owner"}>{composer}</DirectorVoice> : composer,
    {
      me: { id: "usr_sam", role },
      tools: {
        "files.write": write,
        "jobs.compact": compact,
        "jobs.setModel": setModel,
        "jobs.setPermissionMode": setPermissionMode,
        "harnesses.models": () => CLAUDE_MODELS,
        "models.list": () => ({
          items: [
            {
              id: "custom/qwen3-8b",
              name: "qwen3-8b",
              kind: "provider",
              provider: "custom",
              alsoOn: [],
              state: "loaded",
              capabilities: { vision: false, tools: true, reasoning: false },
              nodeName: "studio-mac",
            },
            {
              id: "custom/gemma",
              name: "gemma",
              kind: "provider",
              provider: "custom",
              alsoOn: [],
              state: "loaded",
              capabilities: { vision: false, tools: true, reasoning: false },
              nodeName: "studio-mac",
            },
          ],
          hostedModels: { available: true },
        }),
        "skills.find": () => ({ items: [] }),
        "director.get": () => ({
          available: true,
          enabled: true,
          state: "idle",
          spaceId: "spc_d",
          jobId: "job_d",
        }),
        "voice.settings.get": () => ({
          localAvailable: !voiceOff,
          modes: { agent: !voiceOff },
          settings: { geminiVoice: "Kore" },
        }),
        "voice.start": () => ({ sessionId: "vsn_other", engine: "gemini" }),
        "voice.stop": () => ({ ok: true }),
      },
    },
  );
  return { write, send, compact, setModel, setPermissionMode, ...view };
}

beforeEach(() => {
  window.localStorage.clear();
  resetComposerDraftsForTests();
});

describe("a job's composer", () => {
  it("talks to the local Director from a different job without a fallback", async () => {
    const { callTool } = show({ withVoice: true });
    await userEvent.click(await screen.findByRole("button", { name: "Talk to Director" }));
    await waitFor(() => expect(callTool).toHaveBeenCalledWith("voice.stop", { sessionId: "vsn_other" }));
    expect(callTool.mock.calls.filter(([name]) => name === "voice.start")).toEqual([
      ["voice.start", { mode: "agent", engine: "local", director: true, jobId: "job_d" }, { space: "spc_d" }],
    ]);
    expect(screen.queryByText(/Gemini|Allow the microphone/)).toBeNull();
  });

  it.each([true, false])("reserves the single progress line for Director (director=%s)", (director) => {
    show({ director, turnActive: true });
    const activity = within(screen.getByRole("group", { name: "Agent activity" }));
    expect(activity.getByRole("button", { name: "Stop" })).toBeVisible();
    if (director) {
      expect(activity.getByRole("status")).toHaveTextContent("Thinking…");
      expect(document.querySelector(".engine-dock")).toBeNull();
    } else {
      expect(document.querySelector(".engine-dock")).toBeVisible();
    }
  });

  it("uploads a pasted file once in Director, previews it and sends the preserved draft", async () => {
    const { write, send } = show({ director: true });
    const field = screen.getByPlaceholderText("Message Director…");
    const file = new File(["x"], "plan.png", { type: "image/png" });
    fireEvent.paste(field, {
      clipboardData: {
        getData: () => "",
        items: [{ kind: "file", type: file.type, getAsFile: () => file }],
        files: [file],
      },
    });
    await userEvent.type(field, "Review this");
    await userEvent.click(await screen.findByRole("button", { name: "Preview plan.png" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(field).toHaveFocus());
    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "Review this",
          attachments: [expect.objectContaining({ name: "plan.png" })],
        }),
      ),
    );
    expect(write).toHaveBeenCalledTimes(1);
  });
  it("calls jobs.compact from the sliders menu where the harness can compact", async () => {
    const { compact } = show();
    await userEvent.click(screen.getByRole("button", { name: "Tools and configuration" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /Compact the conversation/ }));
    await waitFor(() => expect(compact).toHaveBeenCalledWith({ jobId: "job_1" }, expect.anything()));
  });

  it("offers no Compact where the harness can't", async () => {
    show({ caps: { compaction: false } });
    await userEvent.click(screen.getByRole("button", { name: "Tools and configuration" }));
    expect(await screen.findByRole("menuitem", { name: /Start a new job/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /Compact/ })).not.toBeInTheDocument();
  });

  it("switches the model through jobs.setModel where the harness can", async () => {
    const { setModel } = show();
    await userEvent.click(screen.getAllByRole("button", { name: /^Model: / })[0] as HTMLElement);
    expect(await screen.findByRole("radio", { name: /qwen3-8b/ })).toBeChecked();
    expect(screen.queryByRole("radio", { name: /space.s default/i })).toBeNull();
    await userEvent.click(await screen.findByRole("radio", { name: /gemma/ }));
    await waitFor(() =>
      expect(setModel).toHaveBeenCalledWith({ jobId: "job_1", model: "custom/gemma" }, expect.anything()),
    );
  });

  it("lists Claude Code's own models for a Claude Code job, never TurnPanel's local ones", async () => {
    const { setModel } = show({ on: claudeHarness, model: null });
    const [chip] = await screen.findAllByRole("button", { name: "Model: Default (recommended)" });
    await userEvent.click(chip as HTMLElement);
    const list = await screen.findByRole("radiogroup", { name: "Model" });
    expect(
      within(list)
        .getAllByRole("radio")
        .map((r) => r.textContent),
    ).toEqual(["Default (recommended)", "Opus 5.5", "Sonnet 5.5"]);
    expect(screen.queryByText("qwen3-8b")).not.toBeInTheDocument();
    expect(screen.queryByText("gemma")).not.toBeInTheDocument();
    await userEvent.click(within(list).getByRole("radio", { name: "Opus 5.5" }));
    await waitFor(() =>
      expect(setModel).toHaveBeenCalledWith({ jobId: "job_1", model: "claude-opus-5-5" }, expect.anything()),
    );
  });

  it("switches a Claude Code job's effort with the model it runs on", async () => {
    const { setModel } = show({ on: claudeHarness, model: "claude-opus-5-5" });
    const [chip] = await screen.findAllByRole("button", { name: "Model: Opus 5.5" });
    await userEvent.click(chip as HTMLElement);
    const effort = await screen.findByRole("radiogroup", { name: "Effort" });
    expect(within(effort).getByRole("radio", { name: "Medium" })).toBeChecked();
    await userEvent.click(within(effort).getByRole("radio", { name: "High" }));
    await waitFor(() =>
      expect(setModel).toHaveBeenCalledWith(
        { jobId: "job_1", model: "claude-opus-5-5", modelOptions: { effort: "high" } },
        expect.anything(),
      ),
    );
    await userEvent.click(screen.getByRole("switch", { name: "Fast mode" }));
    await waitFor(() =>
      expect(setModel).toHaveBeenLastCalledWith(
        { jobId: "job_1", model: "claude-opus-5-5", modelOptions: { fastMode: true } },
        expect.anything(),
      ),
    );
  });

  it("shows the model as a fixed label where the harness can't switch", () => {
    show({ caps: { modelSwitch: false } });
    expect(screen.getAllByRole("img", { name: "Model: custom/qwen3-8b" })).not.toHaveLength(0);
    expect(screen.queryByRole("button", { name: /^Model: / })).not.toBeInTheDocument();
  });

  it("says a harness that can't change modes mid-job can't, and offers nothing to choose", async () => {
    show();
    await userEvent.click(screen.getByRole("button", { name: "Permissions: Ask first" }));
    expect(await screen.findByRole("option", { name: /Ask first/, selected: true })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Automatic/ })).toBeDisabled();
    expect(screen.getByText(/can't change this in a running job/)).toBeInTheDocument();
  });

  it("changes the mode through jobs.setPermissionMode, asking first for one that acts without asking", async () => {
    const { setPermissionMode } = show({ on: switchable("now") });
    await userEvent.click(screen.getByRole("button", { name: "Permissions: Ask first" }));
    const auto = await screen.findByRole("option", { name: /Automatic/ });
    expect(auto).toHaveTextContent("Acts without asking");
    await userEvent.click(auto);
    const dialog = await screen.findByRole("dialog", { name: "Let the harness act without asking?" });
    expect(setPermissionMode).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Use this mode" }));
    await waitFor(() =>
      expect(setPermissionMode).toHaveBeenCalledWith({ jobId: "job_1", mode: "auto" }, expect.anything()),
    );
  });

  it("asks before Always allow only the first time in a job (ticket #133)", async () => {
    const { setPermissionMode } = show({ on: switchable("now") });
    await userEvent.click(screen.getByRole("button", { name: "Permissions: Ask first" }));
    await userEvent.click(await screen.findByRole("option", { name: /Automatic/ }));
    const dialog = await screen.findByRole("dialog", { name: "Let the harness act without asking?" });
    expect(dialog).toHaveTextContent("The agent will run commands and edit files without asking.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Use this mode" }));
    await waitFor(() => expect(setPermissionMode).toHaveBeenCalledTimes(1));
    // Chosen again in the same job: no second confirmation.
    await userEvent.click(screen.getByRole("button", { name: "Permissions: Ask first" }));
    await userEvent.click(await screen.findByRole("option", { name: /Automatic/ }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(setPermissionMode).toHaveBeenCalledTimes(2));
  });

  it("switches to a mode that still asks without a confirm, and says when it applies from the next turn", async () => {
    const { setPermissionMode } = show({ on: switchable("next_turn") });
    await userEvent.click(screen.getByRole("button", { name: "Permissions: Ask first" }));
    expect(await screen.findByText("Applies from the next turn.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("option", { name: /Plan only/ }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(setPermissionMode).toHaveBeenCalledWith({ jobId: "job_1", mode: "plan" }, expect.anything()),
    );
  });

  it("lets a member change their own job's mode", async () => {
    const { setPermissionMode } = show({ on: switchable("next_turn"), role: "member" });
    await userEvent.click(screen.getByRole("button", { name: "Permissions: Ask first" }));
    await userEvent.click(await screen.findByRole("option", { name: /Plan only/ }));
    await waitFor(() =>
      expect(setPermissionMode).toHaveBeenCalledWith({ jobId: "job_1", mode: "plan" }, expect.anything()),
    );
  });

  it("can't be changed on someone else's job by a member who isn't an admin, and says so", async () => {
    const { setPermissionMode } = show({ on: switchable("now"), role: "member", ownerId: "usr_priya" });
    await userEvent.click(screen.getByRole("button", { name: "Permissions: Ask first" }));
    expect(await screen.findByText(/Only the person who started this job/)).toBeInTheDocument();
    const auto = screen.getByRole("option", { name: /Automatic/ });
    expect(auto).toBeDisabled();
    await userEvent.click(auto);
    expect(setPermissionMode).not.toHaveBeenCalled();
  });

  it("offers voice in an empty composer", async () => {
    show({ withVoice: true });
    expect(await screen.findByRole("button", { name: "Talk to Director" })).toBeInTheDocument();
  });

  it("shows no voice control once an admin has turned voice off, only Send", async () => {
    const { callTool } = show({ withVoice: true, voiceOff: true });
    await waitFor(() =>
      expect(callTool.mock.calls.some(([name]) => name === "voice.settings.get")).toBe(true),
    );
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Talk to Director" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send/ })).toBeDisabled();
  });

  it("names the working folder the job started in", () => {
    show();
    expect(screen.getByRole("button", { name: "Working folder: /work/reports" })).toBeInTheDocument();
  });

  it("finds when the running turn began from the turn that hasn't ended", () => {
    const turns = {
      t1: {
        startedAt: "2026-10-25T10:00:00.000Z",
        endedAt: "2026-10-25T10:01:00.000Z",
        outputTokens: 1,
        costUsd: null,
      },
      t2: { startedAt: "2026-10-25T10:05:00.000Z", outputTokens: 0, costUsd: null },
    };
    expect(runStartedAt(turns, true)).toBe(Date.parse("2026-10-25T10:05:00.000Z"));
    expect(runStartedAt(turns, false)).toBeNull();
    expect(runStartedAt({}, true)).toBeNull();
  });
});
