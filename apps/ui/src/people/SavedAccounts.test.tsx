import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { GithubAccountCard } from "./GithubAccountCard";
import { SavedAccounts } from "./SavedAccounts";

interface Row {
  id: string;
  name: string | null;
  accountLabel: string | null;
  active: boolean;
  rotation: boolean;
  position: number;
  limitedUntil: string | null;
  signedInAt: string | null;
}

/** An in-memory stand-in for the accounts.* tools with GitHub's two accounts. */
function fakeAccounts() {
  const state = {
    rotation: false,
    allowPaidUsage: false,
    items: [
      {
        id: "acc_work",
        name: null,
        accountLabel: "sam-at-work",
        active: true,
        rotation: true,
        position: 0,
        limitedUntil: null,
        signedInAt: null,
      },
      {
        id: "acc_home",
        name: null,
        accountLabel: "sam-at-home",
        active: false,
        rotation: true,
        position: 1,
        limitedUntil: null,
        signedInAt: null,
      },
    ] as Row[],
  };
  const calls: { tool: string; input: unknown }[] = [];
  const out = () => ({
    service: "github",
    label: "GitHub",
    ...state,
    items: state.items.map((r) => ({ ...r })),
  });
  const tools: Record<string, (input: unknown) => unknown> = {
    "accounts.list": () => out(),
    "accounts.switch": (i) => {
      calls.push({ tool: "accounts.switch", input: i });
      const { accountId } = i as { accountId: string };
      for (const r of state.items) r.active = r.id === accountId;
      return out();
    },
    "accounts.setRotation": (i) => {
      calls.push({ tool: "accounts.setRotation", input: i });
      const { enabled, allowPaidUsage } = i as { enabled: boolean; allowPaidUsage?: boolean };
      state.rotation = enabled;
      if (allowPaidUsage !== undefined) state.allowPaidUsage = allowPaidUsage;
      return out();
    },
    "accounts.update": (i) => {
      calls.push({ tool: "accounts.update", input: i });
      const { accountId, name, position } = i as {
        accountId: string;
        name?: string | null;
        position?: number;
      };
      const row = state.items.find((r) => r.id === accountId);
      if (row && name !== undefined) row.name = name;
      if (row && position !== undefined) {
        state.items = state.items.filter((r) => r !== row);
        state.items.splice(position, 0, row);
        state.items.forEach((r, n) => {
          r.position = n;
        });
      }
      return out();
    },
    "accounts.remove": (i) => {
      calls.push({ tool: "accounts.remove", input: i });
      state.items = state.items.filter((r) => r.id !== (i as { accountId: string }).accountId);
      if (state.items[0]) state.items[0].active = true;
      return out();
    },
  };
  return { state, calls, tools };
}

const signedIn = () => ({
  signedIn: true,
  scopes: null,
  expiresAt: null,
  availableInJob: true,
  warnings: [],
  login: "sam-at-work",
  name: "Sam Example",
  signedInAt: "2026-10-31T09:00:00Z",
  unavailable: null,
});

const show = (tools: Record<string, (input: unknown) => unknown>) =>
  renderPage(<GithubAccountCard personId="usr_p" self />, {
    route: "/people/:personId",
    path: "/people/usr_p",
    tools: { "github.account": signedIn, ...tools },
  });

/** Opens an account's menu and picks one of its items. */
async function pick(user: ReturnType<typeof userEvent.setup>, account: string, item: RegExp) {
  await user.click(await screen.findByRole("button", { name: `More for ${account}` }));
  await user.click(await screen.findByRole("menuitem", { name: item }));
}

describe("several accounts", () => {
  it("lists both accounts, says which is in use, and switches", async () => {
    const fake = fakeAccounts();
    show(fake.tools);
    const list = await screen.findByRole("list", { name: "GitHub accounts" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    // One account is marked active, and only that one.
    expect(within(rows[0] as HTMLElement).getByText("Active")).toBeInTheDocument();
    expect(within(rows[1] as HTMLElement).queryByText("Active")).not.toBeInTheDocument();
    expect(rows[0]).toHaveAttribute("aria-current", "true");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Use sam-at-home" }));
    await waitFor(() =>
      expect(fake.calls).toContainEqual({
        tool: "accounts.switch",
        input: { service: "github", accountId: "acc_home" },
      }),
    );
    await waitFor(() => {
      const after = within(screen.getByRole("list", { name: "GitHub accounts" })).getAllByRole("listitem");
      expect(within(after[1] as HTMLElement).getByText("Active")).toBeInTheDocument();
      expect(within(after[0] as HTMLElement).queryByText("Active")).not.toBeInTheDocument();
    });
  });

  it("turns automatic switching on, then lets each account opt out", async () => {
    const fake = fakeAccounts();
    show(fake.tools);
    const user = userEvent.setup();
    const toggle = await screen.findByRole("switch", { name: "Switch GitHub accounts automatically" });
    expect(toggle).not.toBeChecked();
    await user.click(await screen.findByRole("button", { name: "More for sam-at-home" }));
    expect(screen.queryByRole("menuitem", { name: /automatic switching/ })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    await user.click(toggle);
    await waitFor(() =>
      expect(fake.calls).toContainEqual({
        tool: "accounts.setRotation",
        input: { service: "github", enabled: true },
      }),
    );
    await pick(user, "sam-at-home", /Leave out of automatic switching/);
    await waitFor(() =>
      expect(fake.calls).toContainEqual({
        tool: "accounts.update",
        input: { service: "github", accountId: "acc_home", rotation: false },
      }),
    );
  });

  it("renames, reorders and removes an account", async () => {
    const fake = fakeAccounts();
    show(fake.tools);
    const user = userEvent.setup();
    await pick(user, "sam-at-home", /Rename/);
    await user.type(screen.getByLabelText("Name for sam-at-home"), "Side projects");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Side projects")).toBeInTheDocument();
    await pick(user, "Side projects", /Move up/);
    await waitFor(() =>
      expect(fake.calls).toContainEqual({
        tool: "accounts.update",
        input: { service: "github", accountId: "acc_home", position: 0 },
      }),
    );
    await pick(user, "Side projects", /Remove/);
    await waitFor(() =>
      expect(screen.queryByRole("list", { name: "GitHub accounts" })).not.toBeInTheDocument(),
    );
  });

  it("adds another account with newAccount, keeping the one in use", async () => {
    const fake = fakeAccounts();
    const saved: unknown[] = [];
    show({
      ...fake.tools,
      "github.useToken": (i) => {
        saved.push(i);
        return { login: "sam-at-home" };
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add another GitHub account" }));
    expect(screen.getByRole("heading", { name: "Add a GitHub account" })).toBeInTheDocument();
    await user.type(screen.getByLabelText("Personal access token"), "ghp_exampleTokenThatIsLong0000");
    await user.click(screen.getByRole("button", { name: "Save token" }));
    expect(await screen.findByText("You're signed in")).toBeInTheDocument();
    expect(saved).toEqual([{ token: "ghp_exampleTokenThatIsLong0000", newAccount: true }]);
  });

  it("for a harness, lets automatic switching use accounts that bill extra usage only when allowed", async () => {
    const fake = fakeAccounts();
    fake.state.rotation = true;
    renderPage(
      <SavedAccounts service="claude-code" label="Claude Code" onAdd={() => {}} onSignInAgain={() => {}} />,
      {
        tools: fake.tools,
      },
    );
    const paid = await screen.findByRole("checkbox", {
      name: /Also switch to accounts that bill extra usage/,
    });
    expect(paid).not.toBeChecked();
    const user = userEvent.setup();
    await user.click(paid);
    await waitFor(() =>
      expect(fake.calls).toContainEqual({
        tool: "accounts.setRotation",
        input: { service: "claude-code", enabled: true, allowPaidUsage: true },
      }),
    );
  });

  it("doesn't offer extra usage for GitHub, which has none", async () => {
    const fake = fakeAccounts();
    fake.state.rotation = true;
    show(fake.tools);
    await screen.findByRole("switch", { name: "Switch GitHub accounts automatically" });
    expect(screen.queryByRole("checkbox", { name: /bill extra usage/ })).toBeNull();
  });
});
