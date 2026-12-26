import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { toolKey } from "../api/hooks";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { ToolsSettings } from "./Tools";

const space = { ...marketing, role: "admin" as const };

const mode = { id: "acceptEdits", label: "Accept edits", description: "Edits files without asking." };
const harness = (over: Record<string, unknown>) => ({
  id: "codex",
  label: "Codex",
  adapter: "codex",
  builtIn: false,
  installed: false,
  version: null,
  pinnedVersion: "0.9.0",
  updateAvailable: false,
  autoUpdate: false,
  latestVersion: null,
  latestAcpVersion: null,
  health: { state: "ok", problem: null, checkedAt: null },
  installedAt: null,
  installedBy: null,
  loginFlow: "device_code",
  permissionModes: [mode],
  permissionMode: "acceptEdits",
  capabilities: {},
  logins: [],
  ...over,
});

describe("tools settings", () => {
  it("names the source before installing, then installs", async () => {
    const calls: unknown[] = [];
    renderPage(<ToolsSettings />, {
      space,
      tools: {
        "harnesses.list": () => ({ items: [harness({})] }),
        "harnesses.install": (input) => {
          calls.push(input);
          return harness({ installed: true, version: "0.9.0" });
        },
      },
    });
    const user = userEvent.setup();
    expect(await screen.findByText("Not installed")).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Install" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/npm package @openai\/codex/)).toBeInTheDocument();
    expect(calls).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "Install" }));
    await waitFor(() => expect(calls).toEqual([{ harness: "codex" }]));
  });

  it("drops the harness's cached models after an install, so the picker asks the new version", async () => {
    const { queryClient } = renderPage(<ToolsSettings />, {
      space,
      tools: {
        "harnesses.list": () => ({ items: [harness({})] }),
        "harnesses.install": () => harness({ installed: true, version: "0.9.0" }),
      },
    });
    const key = toolKey("harnesses.models", space.id, { harness: "codex" });
    queryClient.setQueryData(key, {
      harness: "codex",
      items: [],
      defaultModel: null,
      source: "reported",
      note: null,
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Install" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Install" }));
    await waitFor(() => expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true));
  });

  it("shows the output of a failed install and tries again", async () => {
    let attempts = 0;
    renderPage(<ToolsSettings />, {
      space,
      tools: {
        "harnesses.list": () => ({ items: [harness({})] }),
        "harnesses.install": () => {
          attempts += 1;
          return attempts === 1
            ? new ApiError("unavailable", "Installing Codex failed (exit code 1).", {
                installLog:
                  "npm error code ENOTFOUND\nnpm error A complete log can be found in /example/debug.log",
              })
            : harness({ installed: true, version: "0.9.0" });
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Install" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Install" }));
    expect(await screen.findByText(/npm error code ENOTFOUND/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Copy log" }));
    expect(await navigator.clipboard.readText()).toBe(
      "npm error code ENOTFOUND\nnpm error A complete log can be found in /example/debug.log",
    );
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(attempts).toBe(2));
  });

  it("shows version, update, account and the mode a new job starts in for an installed harness", async () => {
    renderPage(<ToolsSettings />, {
      space,
      tools: {
        "harnesses.list": () => ({
          items: [
            harness({
              installed: true,
              version: "0.8.0",
              updateAvailable: true,
              logins: [
                {
                  personId: "usr_01j0000000000000000000sam",
                  state: "signed_in",
                  accountLabel: "sam@example.org",
                  checkedAt: null,
                },
              ],
            }),
          ],
        }),
      },
    });
    expect(await screen.findByText("Update available")).toBeInTheDocument();
    // A line of facts under the name, then the sign-in and the starting mode as their own rows.
    expect(await screen.findByText("Version 0.8.0 · 0.9.0 available")).toBeInTheDocument();
    expect(screen.getByText("Signed in, in every space")).toBeInTheDocument();
    // The account on a line of its own, truncating by itself with the whole address on hover.
    const account = screen.getByText("sam@example.org");
    expect(account).toHaveClass("truncate");
    expect(account).toHaveAttribute("title", "sam@example.org");
    expect(screen.getByText("Start in Accept edits")).toBeInTheDocument();
  });

  it("says a broken harness doesn't run, in its own words, and reinstalls it from scratch", async () => {
    const calls: unknown[] = [];
    let repaired = false;
    const broken = harness({
      installed: true,
      version: "0.9.0",
      health: { state: "broken", problem: "Codex didn't start: ERR_MODULE_NOT_FOUND", checkedAt: null },
    });
    renderPage(<ToolsSettings />, {
      space,
      tools: {
        "harnesses.list": () => ({
          items: [repaired ? harness({ installed: true, version: "0.9.0" }) : broken],
        }),
        "harnesses.reinstall": (input) => {
          calls.push(input);
          repaired = true;
          return harness({ installed: true, version: "0.9.0" });
        },
      },
    });
    const user = userEvent.setup();
    expect(await screen.findByText("Broken")).toBeInTheDocument();
    expect(screen.getByText(/ERR_MODULE_NOT_FOUND/)).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Reinstall" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/installs it again from scratch/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Reinstall" }));
    await waitFor(() => expect(calls).toEqual([{ harness: "codex" }]));
    await waitFor(() => expect(screen.queryByText("Broken")).toBeNull());
  });

  it("checks an installed harness nobody has checked yet, and again on request", async () => {
    const checks: unknown[] = [];
    renderPage(<ToolsSettings />, {
      space,
      tools: {
        "harnesses.list": () => ({
          items: [
            harness({
              installed: true,
              version: "0.9.0",
              health: { state: "unchecked", problem: null, checkedAt: null },
            }),
          ],
        }),
        "harnesses.check": (input) => {
          checks.push(input);
          return harness({ installed: true, version: "0.9.0" });
        },
      },
    });
    const user = userEvent.setup();
    await waitFor(() => expect(checks).toEqual([{ harness: "codex" }]));
    await user.click(screen.getByRole("button", { name: "Check Codex again" }));
    await waitFor(() => expect(checks).toHaveLength(2));
  });

  it("tells a member who can't reinstall to ask an admin", async () => {
    renderPage(<ToolsSettings />, {
      space: { ...marketing, role: "member" as const },
      tools: {
        "harnesses.list": () => ({
          items: [
            harness({
              installed: true,
              health: { state: "broken", problem: "exec format error", checkedAt: null },
            }),
          ],
        }),
      },
    });
    expect(await screen.findByText(/Ask a space admin to reinstall it/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reinstall" })).toBeNull();
  });

  it("signs in through the sign-in dialog and offers to start a job", async () => {
    let signedIn = false;
    const { router } = renderPage(<ToolsSettings />, {
      space,
      route: "/spaces/:spaceId/settings/tools",
      path: "/spaces/spc_marketing/settings/tools",
      tools: {
        "harnesses.list": () => ({ items: [harness({ installed: true, version: "0.9.0" })] }),
        "harnesses.login": () => ({
          loginId: "req_1",
          flow: "device_code",
          url: "https://auth.openai.com/codex/device",
          userCode: "H8TX-INYJ0",
          instructions: "Open the link and enter the code.",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
        "harnesses.loginStatus": () => {
          const out = {
            state: signedIn ? "signed_in" : "pending",
            accountLabel: signedIn ? "ChatGPT" : null,
            checkedAt: "x",
            message: null,
          };
          signedIn = true;
          return out;
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Sign in to Codex" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign in to Codex" });
    expect(await within(dialog).findByLabelText("Your code")).toHaveTextContent("H8TX-INYJ0");
    await user.click(await within(dialog).findByRole("button", { name: "Start a job" }, { timeout: 5000 }));
    expect(router.state.location.pathname).toBe("/spaces/spc_marketing/jobs/new");
    expect(router.state.location.search).toBe("?harness=codex");
  });

  it("keeps Upgrade independent of Auto-update and never installs on toggle", async () => {
    const user = userEvent.setup();
    const calls: unknown[] = [];
    let autoUpdate = false;
    const info = () =>
      harness({
        installed: true,
        version: "0.9.0",
        latestVersion: "0.180.0",
        updateAvailable: true,
        autoUpdate,
      });
    renderPage(<ToolsSettings />, {
      space,
      tools: {
        "harnesses.list": () => ({ items: [info()] }),
        "harnesses.setAutoUpdate": (input) => {
          calls.push(input);
          autoUpdate = (input as { enabled: boolean }).enabled;
          return info();
        },
        "harnesses.update": (input) => {
          calls.push(input);
          return info();
        },
      },
    });
    const toggle = await screen.findByRole("switch", { name: "Auto-update Codex" });
    expect(toggle).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Upgrade" })).toBeEnabled();
    await user.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    await user.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(calls).toEqual([
      { harness: "codex", enabled: true },
      { harness: "codex", enabled: false },
    ]);
    await user.click(screen.getByRole("button", { name: "Upgrade" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Upgrade" }));
    await waitFor(() => expect(calls.at(-1)).toEqual({ harness: "codex" }));
  });

  it("shows the preference read-only to a member and reports an unavailable registry", async () => {
    renderPage(<ToolsSettings />, {
      space: { ...marketing, role: "member" as const },
      tools: {
        "harnesses.list": () => ({
          items: [harness({ installed: true, version: "0.9.0", autoUpdate: true })],
        }),
      },
    });
    expect(await screen.findByText("On")).toBeInTheDocument();
    expect(screen.getByText(/Couldn't look up/)).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "Auto-update Codex" })).toBeNull();
  });
});
