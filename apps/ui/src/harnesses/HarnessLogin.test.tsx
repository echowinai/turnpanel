import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { useTool } from "../api/hooks";
import { owner } from "../testing/fixtures";
import { renderPage, type ToolHandler } from "../testing/harness";
import { codeProblem, HarnessSignInDialog } from "./HarnessLogin";
import type { HarnessInfo } from "./harness";

const harness = (over: Partial<HarnessInfo>): HarnessInfo =>
  ({
    id: "codex",
    label: "Codex",
    adapter: "codex",
    builtIn: false,
    installed: true,
    version: "0.164.0",
    pinnedVersion: "0.164.0",
    updateAvailable: false,
    health: { state: "ok", problem: null, checkedAt: null },
    installedAt: null,
    installedBy: null,
    loginFlow: "device_code",
    accountScope: "person",
    permissionModes: [],
    permissionMode: "untrusted",
    capabilities: {},
    logins: [],
    ...over,
  }) as HarnessInfo;

const codex = harness({});
const claude = harness({ id: "claude-code", label: "Claude Code", loginFlow: "copy_code" });
const cursor = harness({ id: "cursor", label: "Cursor", loginFlow: "device_code", accountScope: "space" });
const opencode = harness({ id: "opencode", label: "OpenCode", loginFlow: "api_key" });

const later = () => new Date(Date.now() + 15 * 60_000).toISOString();
const start = (over: Record<string, unknown> = {}) => ({
  loginId: "req_1",
  flow: "device_code",
  url: "https://auth.openai.com/codex/device",
  userCode: "H8TX-INYJ0",
  instructions: "Open the link and enter the code H8TX-INYJ0.",
  expiresAt: later(),
  ...over,
});
const status = (state: string, over: Record<string, unknown> = {}) => ({
  state,
  accountLabel: null,
  checkedAt: "2026-10-25T12:00:00.000Z",
  message: null,
  ...over,
});

function Open({ h, onStartJob }: { h: HarnessInfo; onStartJob?: () => void }) {
  const [open, setOpen] = useState(true);
  return (
    <HarnessSignInDialog
      open={open}
      onOpenChange={setOpen}
      spaceId="spc_marketing"
      spaceName="Marketing"
      harness={h}
      onStartJob={onStartJob}
    />
  );
}

function show(h: HarnessInfo, tools: Record<string, ToolHandler>, onStartJob?: () => void) {
  const view = renderPage(<Open h={h} {...(onStartJob ? { onStartJob } : {})} />, {
    tools: { "harnesses.list": () => ({ items: [h] }), ...tools },
  });
  return { ...view, user: userEvent.setup() };
}

describe("signing in to a harness", () => {
  it("device code: shows the logo header, the code to copy and the page, waits, then says who is signed in", async () => {
    let checks = 0;
    const onStartJob = vi.fn();
    const { user, callTool } = show(
      codex,
      {
        "harnesses.login": () => start(),
        "harnesses.loginStatus": () => {
          checks += 1;
          return checks === 1 ? status("pending") : status("signed_in", { accountLabel: "ChatGPT" });
        },
      },
      onStartJob,
    );
    const dialog = await screen.findByRole("dialog", { name: "Sign in to Codex" });
    expect(
      within(dialog).getByText("With your ChatGPT account, for you in every space."),
    ).toBeInTheDocument();
    expect(await within(dialog).findByLabelText("Your code")).toHaveTextContent("H8TX-INYJ0");
    expect(within(dialog).getByRole("link", { name: /Open sign-in page/ })).toHaveAttribute(
      "href",
      "https://auth.openai.com/codex/device",
    );
    expect(within(dialog).getByText("Waiting for you to finish")).toBeInTheDocument();
    expect(within(dialog).getByText(/Expires in/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Copy" }));
    expect(await within(dialog).findByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(await within(dialog).findByText("You're signed in", {}, { timeout: 5000 })).toBeInTheDocument();
    expect(within(dialog).getByText("ChatGPT")).toBeInTheDocument();
    expect(within(dialog).getByText(/Codex can start jobs for you in every space now/)).toBeInTheDocument();
    expect(callTool).toHaveBeenCalledWith(
      "harnesses.loginStatus",
      { harness: "codex", loginId: "req_1" },
      expect.objectContaining({ space: "spc_marketing" }),
    );
    await user.click(within(dialog).getByRole("button", { name: "Start a job" }));
    expect(onStartJob).toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("asks for the harness's models again once signed in, so the picker stops saying to sign in", async () => {
    let signedIn = false;
    function ModelsNote() {
      const models = useTool(
        "harnesses.models",
        { harness: "cursor" },
        { space: "spc_marketing", staleTime: 60_000 },
      );
      return <p>{models.data?.note ?? models.data?.items.map((m) => m.label).join(", ")}</p>;
    }
    renderPage(
      <>
        <ModelsNote />
        <Open h={cursor} />
      </>,
      {
        tools: {
          "harnesses.list": () => ({ items: [cursor] }),
          "harnesses.login": () => start({ url: "https://cursor.com/loginDeepControl", userCode: null }),
          "harnesses.loginStatus": () => {
            const was = signedIn;
            signedIn = true;
            return status(was ? "signed_in" : "pending");
          },
          "harnesses.models": () =>
            signedIn
              ? {
                  harness: "cursor",
                  items: [{ id: "auto", label: "Auto", options: [] }],
                  defaultModel: "auto",
                  source: "harness",
                  note: null,
                }
              : {
                  harness: "cursor",
                  items: [],
                  defaultModel: null,
                  source: "none",
                  note: "Sign in to Cursor to see its models.",
                },
        },
      },
    );
    expect(await screen.findByText("Sign in to Cursor to see its models.")).toBeInTheDocument();
    const dialog = await screen.findByRole("dialog", { name: "Sign in to Cursor" });
    expect(await within(dialog).findByText("You're signed in", {}, { timeout: 5000 })).toBeInTheDocument();
    expect(await screen.findByText("Auto")).toBeInTheDocument();
  });

  it("device link without a code (Cursor): just the page and a live wait", async () => {
    show(cursor, {
      "harnesses.login": () => start({ userCode: null, url: "https://cursor.com/loginDeepControl?x=1" }),
      "harnesses.loginStatus": () => status("pending"),
    });
    const dialog = await screen.findByRole("dialog", { name: "Sign in to Cursor" });
    expect(await within(dialog).findByText("Sign in with your Cursor account")).toBeInTheDocument();
    expect(within(dialog).queryByLabelText("Your code")).not.toBeInTheDocument();
    expect(within(dialog).getByText("cursor.com")).toBeInTheDocument();
  });

  it("copy code: checks the pasted code, says when it is refused, and finishes when accepted", async () => {
    const finishes: unknown[] = [];
    let accepted = false;
    const { user } = show(claude, {
      "harnesses.login": (input) => {
        const i = input as { code?: string };
        if (!i.code)
          return start({ flow: "copy_code", url: "https://claude.com/cai/oauth/authorize", userCode: null });
        finishes.push(input);
        accepted = i.code === "good#code123";
        return start({
          flow: "copy_code",
          url: null,
          userCode: null,
          state: accepted ? "signed_in" : "pending",
        });
      },
      "harnesses.loginStatus": () =>
        accepted ? status("signed_in", { accountLabel: "priya@example.org" }) : status("pending"),
    });
    const dialog = await screen.findByRole("dialog", { name: "Sign in to Claude Code" });
    const box = await within(dialog).findByLabelText("Code from the sign-in page");
    expect(within(dialog).getByText("Waiting for your code")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Finish sign-in" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Paste the code from the sign-in page.");
    expect(finishes).toEqual([]);
    await user.type(box, "Paste code here");
    await user.click(within(dialog).getByRole("button", { name: "Finish sign-in" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("isn't a single code");
    await user.clear(box);
    await user.type(box, "wrong#code123");
    await user.click(within(dialog).getByRole("button", { name: "Finish sign-in" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Claude Code didn't accept that code");
    await user.clear(box);
    await user.type(box, " good#code123 ");
    await user.click(within(dialog).getByRole("button", { name: "Finish sign-in" }));
    expect(await within(dialog).findByText("You're signed in")).toBeInTheDocument();
    expect(within(dialog).getByText("priya@example.org")).toBeInTheDocument();
    expect(finishes.at(-1)).toEqual({ harness: "claude-code", loginId: "req_1", code: "good#code123" });
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("local callback: says where the page returns to, or why it can't from here", async () => {
    show(codex, {
      "harnesses.login": () =>
        start({
          flow: "local_callback",
          userCode: null,
          callbackPort: 1455,
          callbackReachable: false,
          instructions: "Codex's sign-in redirects to a page on the machine running this node.",
        }),
      "harnesses.loginStatus": () => status("pending"),
    });
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("Let it come back here")).toBeInTheDocument();
    expect(
      within(dialog).getByText(/redirects to a page on the machine running this node/),
    ).toBeInTheDocument();
  });

  it("local callback that reaches the harness names the port", async () => {
    show(codex, {
      "harnesses.login": () =>
        start({ flow: "local_callback", userCode: null, callbackPort: 1455, callbackReachable: true }),
      "harnesses.loginStatus": () => status("pending"),
    });
    expect(await screen.findByText("localhost:1455")).toBeInTheDocument();
  });

  it("says why the sign-in couldn't start, and tries again", async () => {
    let starts = 0;
    const { user } = show(codex, {
      "harnesses.login": () => {
        starts += 1;
        return starts === 1 ? new ApiError("unavailable", "Codex didn't give a sign-in link.") : start();
      },
      "harnesses.loginStatus": () => status("pending"),
    });
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("Codex couldn't start its sign-in")).toBeInTheDocument();
    expect(within(dialog).getByText("Codex didn't give a sign-in link.")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Try again" }));
    expect(await within(dialog).findByLabelText("Your code")).toBeInTheDocument();
    expect(starts).toBe(2);
  });

  it("shows an attempt that ended, with Try again", async () => {
    show(codex, {
      "harnesses.login": () => start(),
      "harnesses.loginStatus": () =>
        status("signed_out", { message: "The sign-in ended without signing you in. Start again." }),
    });
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("The sign-in didn't finish")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("shows an expired code, with Try again", async () => {
    show(codex, {
      "harnesses.login": () => start({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
      "harnesses.loginStatus": () => status("pending"),
    });
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("This sign-in expired")).toBeInTheDocument();
    expect(within(dialog).getByText("Start again for a new code.")).toBeInTheDocument();
  });

  it("API key: saves the key as the person's own proxied secret, then checks the sign-in", async () => {
    const saved: unknown[] = [];
    const { user, callTool } = show(opencode, {
      "secrets.set": (input) => {
        saved.push(input);
        return {};
      },
      "harnesses.loginStatus": () => (saved.length ? status("signed_in") : status("signed_out")),
    });
    const dialog = await screen.findByRole("dialog", { name: "Sign in to OpenCode" });
    await user.click(await within(dialog).findByRole("radio", { name: "OpenAI" }));
    expect(within(dialog).getByRole("link", { name: "platform.openai.com" })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Save key" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Paste your OpenAI API key.");
    await user.type(within(dialog).getByLabelText("OpenAI API key"), "sk-example-0000000000");
    await user.click(within(dialog).getByRole("button", { name: "Save key" }));
    expect(await within(dialog).findByText("You're signed in")).toBeInTheDocument();
    expect(saved).toEqual([
      {
        name: "OPENAI_API_KEY",
        owner: "person_workspace",
        value: "sk-example-0000000000",
        binding: { mode: "proxy", hosts: ["api.openai.com"], placeholderEnv: "OPENAI_API_KEY" },
      },
    ]);
    expect(callTool).not.toHaveBeenCalledWith("harnesses.login", expect.anything(), expect.anything());
  });

  it("already signed in: says as whom, and signs in again on request", async () => {
    const signedIn = harness({
      logins: [{ personId: owner.id, state: "signed_in", accountLabel: "ChatGPT", checkedAt: null }],
    });
    const { user, callTool } = show(signedIn, {
      "harnesses.login": () => start(),
      "harnesses.loginStatus": () => status("pending"),
    });
    const dialog = await screen.findByRole("dialog", { name: "Codex" });
    expect(within(dialog).getByText("ChatGPT")).toBeInTheDocument();
    expect(callTool).not.toHaveBeenCalledWith("harnesses.login", expect.anything(), expect.anything());
    await user.click(within(dialog).getByRole("button", { name: "Sign in again" }));
    expect(await within(dialog).findByLabelText("Your code")).toBeInTheDocument();
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("harnesses.login", { harness: "codex" }, expect.anything()),
    );
  });

  it("already signed in with two accounts: marks the active one and switches to the other", async () => {
    const row = (id: string, accountLabel: string, active: boolean, position: number) => ({
      id,
      name: null,
      accountLabel,
      active,
      rotation: true,
      position,
      limitedUntil: null,
      signedInAt: null,
    });
    let active = "acc_home";
    const list = () => ({
      service: "claude-code",
      label: "Claude Code",
      rotation: false,
      items: [
        row("acc_home", "sam@example.org", active === "acc_home", 0),
        row("acc_work", "sam.work@example.org", active === "acc_work", 1),
      ],
    });
    const signedIn = harness({
      ...claude,
      logins: [{ personId: owner.id, state: "signed_in", accountLabel: "sam@example.org", checkedAt: null }],
    });
    const { user, callTool } = show(signedIn, {
      "accounts.list": list,
      "accounts.switch": (input) => {
        active = (input as { accountId: string }).accountId;
        return list();
      },
    });
    const dialog = await screen.findByRole("dialog", { name: "Claude Code" });
    const accounts = await within(dialog).findByRole("list", { name: "Your Claude Code accounts" });
    let rows = within(accounts).getAllByRole("listitem");
    expect(rows[0]).toHaveAttribute("aria-current", "true");
    expect(within(rows[0] as HTMLElement).getByText("Active")).toBeInTheDocument();
    expect(within(rows[1] as HTMLElement).queryByText("Active")).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Use sam.work@example.org" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "accounts.switch",
        { service: "claude-code", accountId: "acc_work" },
        expect.anything(),
      ),
    );
    await waitFor(() => {
      rows = within(screen.getByRole("list", { name: "Your Claude Code accounts" })).getAllByRole("listitem");
      expect(within(rows[1] as HTMLElement).getByText("Active")).toBeInTheDocument();
    });
    expect(within(rows[0] as HTMLElement).queryByText("Active")).not.toBeInTheDocument();
  });

  it("adding an account: signs in at once with newAccount, though already signed in", async () => {
    const signedIn = harness({
      logins: [{ personId: owner.id, state: "signed_in", accountLabel: "ChatGPT", checkedAt: null }],
    });
    const view = renderPage(
      <HarnessSignInDialog
        open
        onOpenChange={() => {}}
        spaceId="spc_marketing"
        spaceName="Marketing"
        harness={signedIn}
        addAccount
      />,
      {
        tools: {
          "harnesses.list": () => ({ items: [signedIn] }),
          "harnesses.login": () => start(),
          "harnesses.loginStatus": () => status("pending"),
        },
      },
    );
    const dialog = await screen.findByRole("dialog", { name: "Add a Codex account" });
    expect(await within(dialog).findByLabelText("Your code")).toBeInTheDocument();
    await waitFor(() =>
      expect(view.callTool).toHaveBeenCalledWith(
        "harnesses.login",
        { harness: "codex", newAccount: true },
        expect.anything(),
      ),
    );
  });

  it("a per-space harness (Cursor) keeps the space wording", async () => {
    show(cursor, {
      "harnesses.login": () => start({ userCode: null }),
      "harnesses.loginStatus": () => status("pending"),
    });
    const dialog = await screen.findByRole("dialog", { name: "Sign in to Cursor" });
    expect(within(dialog).getByText(/, for you in Marketing\.$/)).toBeInTheDocument();
  });

  it("Codex: offers an API key instead of the browser sign-in, and saves it for every space", async () => {
    const saved: unknown[] = [];
    const { user } = show(codex, {
      "harnesses.login": () => start(),
      "harnesses.loginStatus": () => (saved.length ? status("signed_in") : status("pending")),
      "secrets.set": (input) => {
        saved.push(input);
        return {};
      },
    });
    const dialog = await screen.findByRole("dialog", { name: "Sign in to Codex" });
    await user.click(await within(dialog).findByRole("button", { name: "Use an API key instead" }));
    expect(within(dialog).queryByLabelText("Your code")).not.toBeInTheDocument();
    expect(within(dialog).getByText(/saved as your own secret for every space/)).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText(/API key/), "sk-example-0000000000");
    await user.click(within(dialog).getByRole("button", { name: "Save key" }));
    expect(await within(dialog).findByText("You're signed in")).toBeInTheDocument();
    expect(saved).toEqual([expect.objectContaining({ name: "CODEX_API_KEY", owner: "person_workspace" })]);
  });

  it("signs out: calls harnesses.logout, refreshes the lists and closes", async () => {
    const signedIn = harness({
      id: "claude-code",
      label: "Claude Code",
      loginFlow: "copy_code",
      logins: [
        { personId: owner.id, state: "signed_in", accountLabel: "priya@example.org", checkedAt: null },
      ],
    });
    let lists = 0;
    let accounts = 0;
    function Probe() {
      useTool("harnesses.list", {}, { space: "spc_marketing" });
      useTool("harnesses.accounts", {});
      return null;
    }
    const { user, callTool } = (() => {
      const view = renderPage(
        <>
          <Probe />
          <Open h={signedIn} />
        </>,
        {
          tools: {
            "harnesses.list": () => {
              lists += 1;
              return { items: [signedIn] };
            },
            "harnesses.accounts": () => {
              accounts += 1;
              return { items: [] };
            },
            "harnesses.logout": () => ({ signedOut: true }),
          },
        },
      );
      return { ...view, user: userEvent.setup() };
    })();
    const dialog = await screen.findByRole("dialog", { name: "Claude Code" });
    expect(within(dialog).getByText(/for Claude Code in every space/)).toBeInTheDocument();
    expect(within(dialog).getByText(/remove it from your Claude account's settings/)).toBeInTheDocument();
    await waitFor(() => expect(lists).toBe(1));
    await user.click(within(dialog).getByRole("button", { name: "Sign out" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "harnesses.logout",
        { harness: "claude-code" },
        expect.anything(),
      ),
    );
    await waitFor(() => expect(lists).toBeGreaterThan(1));
    await waitFor(() => expect(accounts).toBeGreaterThan(1));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("closes on Escape", async () => {
    const { user } = show(codex, {
      "harnesses.login": () => start(),
      "harnesses.loginStatus": () => status("pending"),
    });
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("codeProblem", () => {
  it("wants one unbroken code", () => {
    expect(codeProblem("  ")).toMatch(/Paste the code/);
    expect(codeProblem("abc def")).toMatch(/single code/);
    expect(codeProblem("abc")).toMatch(/too short/);
    expect(codeProblem(" abcd#efgh ")).toBeNull();
  });
});
