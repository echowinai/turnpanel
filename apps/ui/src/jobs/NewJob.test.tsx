import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Outlet } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetComposerDraftsForTests } from "../composer/drafts";
import type { HarnessInfo } from "../harnesses/harness";
import { makeJob, marketing, superSpace } from "../testing/fixtures";
import { renderPage, type ToolHandler } from "../testing/harness";
import { forgetNewJobDrafts, NewJob, workdirFor } from "./NewJob";

const pi = {
  id: "pi",
  label: "pi",
  installed: true,
  loginFlow: "none",
  logins: [] as HarnessInfo["logins"],
  permissionMode: "ask",
  permissionModes: [
    { id: "ask", label: "Ask first", description: "Asks before running commands." },
    { id: "auto", label: "Auto", description: "Runs without asking." },
  ],
  capabilities: {
    anyModel: true,
    steering: true,
    compaction: false,
    modelSwitch: false,
    images: true,
    nativeSkills: true,
  },
};
const claude = {
  ...pi,
  id: "claude-code",
  label: "Claude Code",
  loginFlow: "device",
  capabilities: { ...pi.capabilities, anyModel: false },
};

/** Claude Code with no sign-in step, so a job can start on it in a test. */
const claudeReady = { ...claude, loginFlow: "none" };

const CLAUDE_MODELS = {
  harness: "claude-code",
  items: [
    { id: "default", label: "Default (recommended)", isDefault: true, resolvesTo: "Opus 5.5", options: [] },
    {
      id: "claude-sonnet-5-5",
      label: "Sonnet 5.5",
      options: [
        {
          kind: "select",
          id: "effort",
          label: "Effort",
          choices: [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
          ],
        },
      ],
    },
  ],
  defaultModel: "default",
  source: "reported",
  note: null,
};

const LOCAL_MODELS = {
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
  ],
  hostedModels: { available: true },
};

function show(
  start = vi.fn(() => makeJob({ id: "job_new", title: "New" })),
  harnesses = [pi],
  extra: {
    space?: typeof superSpace;
    tools?: Record<string, ToolHandler>;
    path?: string;
    visible?: string[];
  } = {},
) {
  const view = renderPage(<NewJob />, {
    route: "/spaces/spc_marketing/jobs/new",
    ...(extra.visible ? { visible: extra.visible } : {}),
    ...(extra.path ? { path: extra.path } : {}),
    ...(extra.space ? { space: extra.space } : {}),
    tools: {
      ...extra.tools,
      "harnesses.list": () => ({ items: [...harnesses] }),
      "files.list": (input) => {
        const path = (input as { path: string }).path;
        const dir = (name: string) => ({
          name,
          path: `${path}/${name}`,
          kind: "dir",
          size: 0,
          modifiedAt: "",
        });
        if (path === "/mnt") return { path, entries: [{ ...dir("reports"), path: "/mnt/reports" }] };
        if (path === "/work") return { path, entries: [dir("reports")] };
        if (path === "/work/reports") return { path, entries: [dir("2026")] };
        return { path, entries: [] };
      },
      "models.list": () => LOCAL_MODELS,
      "harnesses.models": () => CLAUDE_MODELS,
      "skills.find": () => ({ items: [] }),
      "voice.settings.get": () => ({ settings: {}, effective: {} }),
      "jobs.start": start,
    },
  });
  return { start, ...view };
}

beforeEach(() => {
  window.localStorage.clear();
  resetComposerDraftsForTests();
  forgetNewJobDrafts();
});

describe("the new job page", () => {
  it("takes a prompt that arrives while the page is already open (the checklist card lives here)", async () => {
    const { router } = show();
    expect(await screen.findByLabelText("Message pi")).toHaveValue("");
    await act(() =>
      router.navigate(
        `/spaces/spc_marketing/jobs/new?prompt=${encodeURIComponent("Help me make an app for ")}`,
      ),
    );
    await waitFor(() => expect(screen.getByLabelText("Message pi")).toHaveValue("Help me make an app for "));
    await waitFor(() => expect(router.state.location.search).toBe(""));
  });

  it("starts the message from a link's prompt, then drops it from the address", async () => {
    const { router } = show(undefined, [pi], {
      path: `/spaces/spc_marketing/jobs/new?prompt=${encodeURIComponent("Help me make an app for ")}`,
    });
    expect(await screen.findByLabelText("Message pi")).toHaveValue("Help me make an app for ");
    await waitFor(() => expect(router.state.location.search).toBe(""));
  });

  it("is v1's new chat screen: who does it, the model, the working folder, and the composer at the bottom", async () => {
    show();
    expect(await screen.findByRole("heading", { name: "Who should do this job?" })).toBeInTheDocument();
    expect(
      screen.getByText("Pick one, or just start typing. This is the default.", { exact: false }),
    ).toBeInTheDocument();
    const choices = await screen.findByRole("radiogroup", { name: "Who should do this job?" });
    expect(within(choices).getByRole("radio", { name: /pi/ })).toBeChecked();
    expect(screen.getByText("Model")).toBeInTheDocument();
    expect(await screen.findByRole("radiogroup", { name: "Model" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Model: / })).toBeInTheDocument();
    expect(screen.getByText("Working folder")).toBeInTheDocument();
    expect(screen.getByLabelText("Message pi")).toHaveAttribute("placeholder", "What would you like to do?");
    expect(screen.getByRole("button", { name: "Start job" })).toBeDisabled();
    // On the page as choice tiles under Model, and as the composer's shield.
    expect(screen.getByText("Permissions")).toBeInTheDocument();
    const perms = screen.getByRole("radiogroup", { name: "Permissions" });
    expect(within(perms).getByRole("radio", { name: /Ask first/ })).toBeChecked();
    expect(screen.getByRole("button", { name: "Permissions: Ask first" })).toBeInTheDocument();
  });

  it("starts the job with the message, the harness and the working folder", async () => {
    const { start, router } = show();
    await userEvent.type(await screen.findByLabelText("Message pi"), "Tidy the folder");
    await userEvent.click(screen.getAllByRole("button", { name: /^Choose folder/ })[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog");
    const folders = within(dialog).getByRole("listbox", { name: "Folders" });
    await userEvent.dblClick(await within(folders).findByRole("option", { name: "reports" }));
    await userEvent.click(await within(dialog).findByRole("option", { name: "2026" }));
    await userEvent.click(await within(dialog).findByRole("button", { name: "Use this folder" }));
    expect(await screen.findByText("/work/reports/2026", { selector: "span" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Start job" }));
    await waitFor(() =>
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({
          message: { text: "Tidy the folder", attachments: [] },
          harness: "pi",
          workdir: "/work/reports/2026",
        }),
        expect.anything(),
      ),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe("/spaces/spc_marketing/jobs/job_new"));
  });

  it("lists a chosen folder under Recent folders, one click to return to it, and Use /work to reset", async () => {
    show();
    await userEvent.click(
      (await screen.findAllByRole("button", { name: /^Choose folder/ }))[0] as HTMLElement,
    );
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(
      await within(within(dialog).getByRole("listbox", { name: "Folders" })).findByRole("option", {
        name: "reports",
      }),
    );
    await userEvent.click(await within(dialog).findByRole("button", { name: "Use this folder" }));
    expect(await screen.findByText("/work/reports", { selector: "span" })).toBeInTheDocument();
    expect(screen.queryByText("Recent folders")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Use /work" }));
    expect(await screen.findByText("/work", { selector: "span" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Use /work" })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "/work/reports" }));
    expect(await screen.findByText("/work/reports", { selector: "span" })).toBeInTheDocument();
  });

  it("browses the computer's own folders in the Computer space", async () => {
    const { start } = show(undefined, [pi], {
      space: superSpace,
      tools: {
        "host.folders.list": (input) => {
          const path = (input as { path?: string }).path ?? "/Users/sam";
          return {
            path,
            parent: path === "/Users/sam" ? "/Users" : "/Users/sam",
            shareable: true,
            roots: [{ label: "Home", path: "/Users/sam" }],
            entries: path === "/Users/sam" ? [{ name: "code", path: "/Users/sam/code" }] : [],
            truncated: false,
          };
        },
      },
    });
    await userEvent.type(await screen.findByLabelText("Message pi"), "go");
    await userEvent.click(
      (await screen.findAllByRole("button", { name: /^Choose folder/ }))[0] as HTMLElement,
    );
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(await within(dialog).findByRole("option", { name: "code" }));
    await userEvent.click(await within(dialog).findByRole("button", { name: "Choose this folder" }));
    expect(await screen.findByText("/Users/sam/code", { selector: "span" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Start job" }));
    await waitFor(() =>
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({ workdir: "/Users/sam/code" }),
        expect.anything(),
      ),
    );
  });

  it("starts on the mode chosen on the page, when the person may set it", async () => {
    const { start } = show();
    await userEvent.type(await screen.findByLabelText("Message pi"), "go");
    const perms = screen.getByRole("radiogroup", { name: "Permissions" });
    await userEvent.click(within(perms).getByRole("radio", { name: /Auto/ }));
    await userEvent.click(screen.getByRole("button", { name: "Start job" }));
    await waitFor(() =>
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({ permissionMode: "auto" }),
        expect.anything(),
      ),
    );
  });

  it("offers each installed harness and won't start on one that needs a sign-in", async () => {
    const { start } = show(undefined, [pi, claude]);
    const choices = await screen.findByRole("radiogroup", { name: "Who should do this job?" });
    await userEvent.click(within(choices).getByRole("radio", { name: /Claude Code/ }));
    expect(within(choices).getByRole("radio", { name: /Claude Code/ })).toBeChecked();
    expect(within(choices).getByText("Sign in to use")).toBeInTheDocument();
    // Signing in is the one thing to do: no model, permissions, folder or composer to fill in first.
    const signIn = screen.getByRole("region", { name: "Sign in to Claude Code" });
    expect(within(signIn).getByText("You're not signed in to Claude Code")).toBeInTheDocument();
    expect(within(signIn).getByRole("button", { name: "Sign in to Claude Code" })).toBeInTheDocument();
    expect(screen.queryByText("Model")).toBeNull();
    expect(screen.queryByText("Working folder")).toBeNull();
    expect(screen.queryByLabelText("Message Claude Code")).toBeNull();
    expect(screen.queryByRole("button", { name: "Start job" })).toBeNull();
    // Back on a harness that needs no sign-in, everything returns.
    await userEvent.click(within(choices).getByRole("radio", { name: /pi/ }));
    expect(await screen.findByLabelText("Message pi")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /Sign in to/ })).toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it("opens the sign-in dialog for a harness that needs one, and arrives with a harness chosen from a link", async () => {
    const view = renderPage(<NewJob />, {
      route: "/spaces/spc_marketing/jobs/new",
      path: "/spaces/spc_marketing/jobs/new?harness=claude-code",
      tools: {
        "harnesses.list": () => ({ items: [pi, { ...claude, loginFlow: "copy_code" }] }),
        "files.list": () => ({ path: "/work", entries: [] }),
        "models.list": () => LOCAL_MODELS,
        "harnesses.models": () => CLAUDE_MODELS,
        "skills.find": () => ({ items: [] }),
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
        "harnesses.login": () => ({
          loginId: "req_1",
          flow: "copy_code",
          url: "https://claude.com/cai/oauth/authorize",
          userCode: null,
          instructions: "Open the link.",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
        "harnesses.loginStatus": () => ({
          state: "pending",
          accountLabel: null,
          checkedAt: "x",
          message: null,
        }),
      },
    });
    const choices = await screen.findByRole("radiogroup", { name: "Who should do this job?" });
    expect(within(choices).getByRole("radio", { name: /Claude Code/ })).toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "Sign in to Claude Code" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign in to Claude Code" });
    expect(await within(dialog).findByLabelText("Code from the sign-in page")).toBeInTheDocument();
    expect(view.callTool).toHaveBeenCalledWith(
      "harnesses.login",
      { harness: "claude-code" },
      expect.anything(),
    );
  });

  it("offers TurnPanel's models for pi and links to custom models settings", async () => {
    const { router } = show(undefined, [pi, claudeReady]);
    expect(await screen.findByRole("radio", { name: /qwen3-8b/ })).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: /Sonnet 5.5/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Custom models" }));
    expect(router.state.location.pathname).toBe("/settings/models");
    expect(router.state.location.search).toBe("?tab=providers");
  });

  it("offers Claude Code's own models and effort for Claude Code, and starts on the choice", async () => {
    const { start } = show(undefined, [pi, claudeReady]);
    const choices = await screen.findByRole("radiogroup", { name: "Who should do this job?" });
    await userEvent.click(within(choices).getByRole("radio", { name: /Claude Code/ }));
    const list = await screen.findByRole("radiogroup", { name: "Model" });
    expect(within(list).getAllByRole("radio")).toHaveLength(2);
    expect(screen.queryByText("qwen3-8b")).not.toBeInTheDocument();
    await userEvent.click(within(list).getByRole("radio", { name: "Sonnet 5.5" }));
    await userEvent.click(
      within(await screen.findByRole("radiogroup", { name: "Effort" })).getByRole("radio", { name: "Low" }),
    );
    await userEvent.type(screen.getByLabelText("Message Claude Code"), "Tidy the folder");
    await userEvent.click(screen.getByRole("button", { name: "Start job" }));
    await waitFor(() =>
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({
          harness: "claude-code",
          model: "claude-sonnet-5-5",
          modelOptions: { effort: "low" },
        }),
        expect.anything(),
      ),
    );
  });

  it("resets the model to the new harness's default when the harness changes", async () => {
    const { start } = show(undefined, [pi, claudeReady]);
    const choices = await screen.findByRole("radiogroup", { name: "Who should do this job?" });
    await userEvent.click(within(choices).getByRole("radio", { name: /Claude Code/ }));
    await userEvent.click(await screen.findByRole("radio", { name: "Sonnet 5.5" }));
    await userEvent.click(within(choices).getByRole("radio", { name: /pi/ }));
    await userEvent.click(within(choices).getByRole("radio", { name: /Claude Code/ }));
    expect(await screen.findByRole("button", { name: "Model: Opus 5.5" })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Message Claude Code"), "hello");
    await userEvent.click(screen.getByRole("button", { name: "Start job" }));
    await waitFor(() => expect(start).toHaveBeenCalled());
    const input = (start.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(input.model).toBeUndefined();
    expect(input.modelOptions).toBeUndefined();
  });

  it("starts on the space's default harness and model", async () => {
    const { start } = show(undefined, [pi, claudeReady], {
      tools: {
        "space.settings.get": () => ({
          description: null,
          defaultHarnessModel: {
            harness: "claude-code",
            model: "claude-sonnet-5-5",
            modelOptions: { effort: "low" },
          },
          fallbackModel: null,
          backgroundModel: null,
          idleTimeoutMinutes: 10,
          concurrentJobLimit: 4,
          browserCdp: false,
          browserMaxTabs: 20,
          autoContinue: true,
          autoContinueLimit: 5,
        }),
      },
    });
    const choices = await screen.findByRole("radiogroup", { name: "Who should do this job?" });
    await waitFor(() => expect(within(choices).getByRole("radio", { name: /Claude Code/ })).toBeChecked());
    expect((await screen.findAllByRole("button", { name: "Model: Sonnet 5.5" })).length).toBeGreaterThan(0);
    await userEvent.type(screen.getByLabelText("Message Claude Code"), "Tidy the folder");
    await userEvent.click(screen.getByRole("button", { name: "Start job" }));
    await waitFor(() =>
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({
          harness: "claude-code",
          model: "claude-sonnet-5-5",
          modelOptions: { effort: "low" },
        }),
        expect.anything(),
      ),
    );
  });

  it("starts on the harness, model and permission mode of the person's last job in the space", async () => {
    const mine = (id: string, createdAt: string, over: Record<string, unknown>) =>
      makeJob({ id, title: id, createdAt, ...over });
    const { start } = show(undefined, [pi, claudeReady], {
      tools: {
        "jobs.list": () => ({
          items: [
            mine("job_old", "2026-10-20T09:00:00.000Z", { harness: "pi", model: "custom/qwen3-8b" }),
            mine("job_last", "2026-10-24T09:00:00.000Z", {
              harness: "claude-code",
              model: "claude-sonnet-5-5",
              modelOptions: { effort: "low" },
              permissionMode: "auto",
            }),
            mine("job_theirs", "2026-10-25T09:00:00.000Z", { harness: "pi", ownerId: "usr_priya" }),
          ],
          nextCursor: null,
        }),
      },
    });
    const choices = await screen.findByRole("radiogroup", { name: "Who should do this job?" });
    await waitFor(() => expect(within(choices).getByRole("radio", { name: /Claude Code/ })).toBeChecked());
    expect((await screen.findAllByRole("button", { name: "Model: Sonnet 5.5" })).length).toBeGreaterThan(0);
    const perms = screen.getByRole("radiogroup", { name: "Permissions" });
    expect(within(perms).getByRole("radio", { name: /Auto/ })).toBeChecked();
    expect(screen.getByRole("button", { name: "Permissions: Auto" })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Message Claude Code"), "Tidy the folder");
    await userEvent.click(screen.getByRole("button", { name: "Start job" }));
    await waitFor(() =>
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({
          harness: "claude-code",
          model: "claude-sonnet-5-5",
          modelOptions: { effort: "low" },
          permissionMode: "auto",
        }),
        expect.anything(),
      ),
    );
  });

  it("says when no harness is installed", async () => {
    show(undefined, []);
    expect(await screen.findByText(/No harness is installed in this space yet/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start job" })).toBeDisabled();
  });

  it("keeps a subfolder inside its base", () => {
    expect(workdirFor("/work", "../x/./y")).toBe("/work/x/y");
    expect(workdirFor("/work", "")).toBe("/work");
  });
});

describe("adding a harness beside the choices", () => {
  it("opens Harnesses directly and restores the complete draft with a refreshed list on Back", async () => {
    const user = userEvent.setup();
    const rows = [pi, claudeReady];
    const start = vi.fn(() => makeJob({ id: "job_new", title: "New" }));
    const view = renderPage(<NewJob />, {
      path: "/spaces/spc_marketing/jobs/new?harness=pi",
      routes: [
        {
          element: <Outlet context={marketing} />,
          children: [
            { path: "/spaces/:id/jobs/new", element: <NewJob /> },
            { path: "/spaces/:id/settings/tools", element: <h1>Harnesses</h1> },
            { path: "/spaces/:id/jobs/:jobId", element: <h1>Started</h1> },
          ],
        },
      ],
      tools: {
        "harnesses.list": () => ({ items: [...rows] }),
        "models.list": () => LOCAL_MODELS,
        "harnesses.models": () => CLAUDE_MODELS,
        "files.list": (input) => ({
          path: (input as { path: string }).path,
          entries: [{ name: "garden", path: "/work/garden", kind: "dir", size: 0, modifiedAt: "" }],
        }),
        "files.write": () => ({}),
        "jobs.list": () => ({ items: [] }),
        "space.settings.get": () => ({}),
        "skills.find": () => ({ items: [] }),
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
        "jobs.start": start,
      },
    });
    await user.click(await screen.findByRole("radio", { name: /Claude Code/ }));
    await user.click(
      within(await screen.findByRole("radiogroup", { name: "Model" })).getByRole("radio", {
        name: "Sonnet 5.5",
      }),
    );
    await user.click(
      within(await screen.findByRole("radiogroup", { name: "Effort" })).getByRole("radio", { name: "Low" }),
    );
    await user.type(screen.getByLabelText("Message Claude Code"), "Keep my garden plan");
    await user.click(screen.getAllByRole("button", { name: /^Choose folder/ })[0] as HTMLElement);
    const folders = await screen.findByRole("dialog");
    await user.dblClick(await within(folders).findByRole("option", { name: "garden" }));
    await user.click(within(folders).getByRole("button", { name: "Use this folder" }));
    // The attachment picker creates a temporary input, as browsers do for a native file dialog.
    const click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (
      this: HTMLInputElement,
    ) {
      if (this.type !== "file") return;
      Object.defineProperty(this, "files", {
        value: [new File(["garden"], "garden.txt", { type: "text/plain" })],
      });
      this.dispatchEvent(new Event("change"));
    });
    await user.click(screen.getByRole("button", { name: "Attach files" }));
    click.mockRestore();
    expect(await screen.findByText("garden.txt")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Add a harness" }));
    expect(view.router.state.location.pathname).toBe("/spaces/spc_marketing/settings/tools");
    expect(screen.getByRole("heading", { name: "Harnesses" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    rows.push({ ...pi, id: "cursor", label: "Cursor" });
    await act(() => view.router.navigate(-1));
    expect(await screen.findByLabelText("Message Claude Code")).toHaveValue("Keep my garden plan");
    expect(await screen.findByRole("radio", { name: /Cursor/ })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Claude Code/ })).toBeChecked();
    expect(screen.getByText("garden.txt")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Start job" }));
    await waitFor(() =>
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({
          harness: "claude-code",
          model: "claude-sonnet-5-5",
          modelOptions: { effort: "low" },
          message: {
            text: "Keep my garden plan",
            attachments: [expect.objectContaining({ name: "garden.txt" })],
          },
          workdir: "/work/garden",
        }),
        expect.anything(),
      ),
    );
  });

  it("keeps the direct entry when all harnesses are connected or only custom models are permitted", async () => {
    const user = userEvent.setup();
    const { router } = show(undefined, [pi, claudeReady], {
      visible: ["jobs.start", "harnesses.list", "providers.set"],
    });
    const plus = await screen.findByRole("button", { name: "Add a harness" });
    expect(plus).toHaveAttribute("title", "Add a harness");
    expect(plus).not.toHaveAttribute("aria-haspopup");
    await user.click(plus);
    expect(router.state.location.pathname).toBe("/spaces/spc_marketing/settings/tools");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("hides the entry when no setup action is allowed", async () => {
    show(undefined, [pi], { visible: ["jobs.start", "harnesses.list"] });
    await screen.findByLabelText("Message pi");
    expect(screen.queryByRole("button", { name: "Add a harness" })).not.toBeInTheDocument();
  });
});
