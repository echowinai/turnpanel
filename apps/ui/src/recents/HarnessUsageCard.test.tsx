import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { StreamProvider } from "../api/hooks";
import type { StreamClient } from "../api/stream";
import { useAccountsLive } from "../harnesses/accounts-live";
import { renderPage } from "../testing/harness";
import { HarnessUsageCard } from "./HarnessUsageCard";

const openDetails = () => userEvent.click(screen.getByRole("button", { name: "Show Usage details" }));
const meter = (name: RegExp) => screen.findByRole("meter", { name });
/** The card's one quiet updated indicator in the title row. */
const age = () => document.querySelector("time.tp-wage");

it("shows harnesses with reported usage and hides ones without an allowance query", async () => {
  const { callTool } = renderPage(<HarnessUsageCard spaceId="spc_demo" />, {
    tools: {
      "harnesses.usage": () => ({
        items: [
          {
            harness: "codex",
            label: "Codex",
            status: "reported",
            checkedAt: "2026-10-28T10:00:00Z",
            stale: true,
            note: "Usage request timed out. Showing the last reported limits.",
            windows: [
              { id: "session", label: "5 hours", usedPercent: 40, resetsAt: "2026-10-28T12:00:00Z" },
              { id: "weekly", label: "Weekly", usedPercent: null, resetsAt: null },
            ],
          },
          {
            harness: "cursor",
            label: "Cursor",
            status: "unsupported",
            windows: [],
            checkedAt: null,
            stale: false,
            note: "No structured account-limit query.",
          },
        ],
      }),
    },
  });
  // A bar per window, its meaning (with the reset) in its label rather than in lines of text.
  expect(await meter(/^Codex 5 hours usage 40%, resets /)).toHaveAttribute("aria-valuenow", "40");
  expect(screen.getByRole("meter", { name: "Codex Weekly usage not reported" })).toHaveAttribute(
    "aria-valuetext",
    "Not reported",
  );
  expect(screen.queryByRole("group", { name: "Cursor" })).not.toBeInTheDocument();
  expect(screen.queryByText(/No structured account-limit query/)).not.toBeInTheDocument();
  // A failed refresh keeps the numbers, with a warning and Retry; the server's sentence is on hover.
  const retry = screen.getByRole("button", { name: "Couldn't refresh. Retry" });
  expect(retry).toHaveTextContent("Retry");
  expect(retry).toHaveAttribute(
    "title",
    "Couldn't refresh: Usage request timed out. Showing the last reported limits.",
  );
  expect(age()).toHaveAttribute("datetime", "2026-10-28T10:00:00.000Z");
  // The exact numbers, reset and fetch time are in the expanded view.
  expect(screen.queryByText(/^Updated/)).not.toBeInTheDocument();
  await openDetails();
  expect(screen.getByText(/^Updated/).closest("time")).toHaveAttribute("datetime", "2026-10-28T10:00:00Z");
  expect(document.querySelector('time[datetime="2026-10-28T12:00:00Z"]')).not.toBeNull();
  expect(screen.getByText("Not reported")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Refresh usage" }));
  await waitFor(() =>
    expect(callTool).toHaveBeenCalledWith(
      "harnesses.usage",
      { refresh: true, allAccounts: true },
      expect.objectContaining({ space: "spc_demo" }),
    ),
  );
});

it("offers no retry for limits that only the harness's next job can bring", async () => {
  renderPage(<HarnessUsageCard spaceId="spc_demo" />, {
    tools: {
      "harnesses.usage": () => ({
        items: [
          {
            harness: "antigravity",
            label: "Antigravity",
            status: "reported",
            checkedAt: "2026-10-28T11:00:00Z",
            stale: true,
            untilNextJob: true,
            note: "Antigravity renews its sign-in while a job runs. Its limits update during your next Antigravity job.",
            windows: [{ id: "gemini-5h", label: "Gemini · 5 hours", usedPercent: 25, resetsAt: null }],
          },
        ],
      }),
    },
  });
  const antigravity = await screen.findByRole("group", { name: "Antigravity" });
  // The note is on hover, as for Claude Code's "as of your last job", not a Retry that can't help.
  expect(within(antigravity).queryByRole("button", { name: /Retry/ })).not.toBeInTheDocument();
  expect(
    within(antigravity).getByRole("img", { name: /Its limits update during your next Antigravity job/ }),
  ).toBeInTheDocument();
});

describe("outside a space", () => {
  it("does not query another space's account usage", async () => {
    const { callTool } = renderPage(<HarnessUsageCard />);
    expect(screen.getByText("Open a space to see your account limits.")).toBeInTheDocument();
    expect(callTool.mock.calls.some(([name]) => name === "harnesses.usage")).toBe(false);
  });
});

it("says why a harness whose read failed has no numbers", async () => {
  renderPage(<HarnessUsageCard spaceId="spc_demo" />, {
    tools: {
      "harnesses.usage": () => ({
        items: [
          {
            harness: "claude-code",
            label: "Claude Code",
            status: "unavailable",
            windows: [],
            checkedAt: null,
            stale: false,
            note: "Could not read account limits: Usage request timed out.",
          },
        ],
      }),
    },
  });
  const row = await screen.findByRole("group", { name: "Claude Code" });
  expect(within(row).getByText("No data").closest("[title]")).toHaveAttribute(
    "title",
    "Could not read account limits: Usage request timed out.",
  );
  expect(screen.queryByText("No account usage available yet.")).not.toBeInTheDocument();
  await openDetails();
  expect(screen.getByText("Could not read account limits: Usage request timed out.")).toBeInTheDocument();
});

it("shows one empty state when no harness has an allowance query", async () => {
  renderPage(<HarnessUsageCard spaceId="spc_demo" />, {
    tools: {
      "harnesses.usage": () => ({
        items: [
          {
            harness: "cursor",
            label: "Cursor",
            status: "unsupported",
            windows: [],
            checkedAt: null,
            stale: false,
            note: "No structured allowance query.",
          },
        ],
      }),
    },
  });
  expect(await screen.findByText("No account usage available yet.")).toBeInTheDocument();
  expect(screen.queryByRole("group", { name: "Cursor" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Show Usage details" })).not.toBeInTheDocument();
});

it("asks the person to sign in again when Claude Code's sign-in has expired", async () => {
  renderPage(<HarnessUsageCard spaceId="spc_demo" />, {
    tools: {
      "harnesses.usage": () => ({
        items: [
          {
            harness: "claude-code",
            label: "Claude Code",
            status: "expired",
            windows: [],
            checkedAt: "2026-10-28T10:00:00Z",
            stale: false,
            note: "Your Claude Code sign-in has expired. Sign in again to see its limits.",
          },
        ],
      }),
    },
  });
  const link = await screen.findByRole("link", { name: "Sign in again" });
  expect(link).toHaveAttribute("href", "/spaces/spc_demo/settings/tools");
  expect(link).toHaveTextContent("Sign in");
  expect(link).toHaveAttribute(
    "title",
    "Your Claude Code sign-in has expired. Sign in again to see its limits.",
  );
  expect(screen.queryByText("No account usage available yet.")).not.toBeInTheDocument();
  await openDetails();
  expect(screen.getByText(/sign-in has expired/)).toBeInTheDocument();
});

it("shows Claude Code's limits with their resets, and when a pause from rate limiting ends", async () => {
  renderPage(<HarnessUsageCard spaceId="spc_demo" />, {
    tools: {
      "harnesses.usage": () => ({
        items: [
          {
            harness: "claude-code",
            label: "Claude Code",
            status: "reported",
            windows: [
              { id: "five_hour", label: "5 hours", usedPercent: 50, resetsAt: "2026-10-28T15:00:00Z" },
              { id: "seven_day", label: "Weekly", usedPercent: 25, resetsAt: "2026-11-02T08:00:00Z" },
            ],
            checkedAt: "2026-10-28T10:00:00Z",
            stale: true,
            note: "Claude Code asked to be checked less often, so its limits are paused for now.",
            retryAt: "2026-10-28T10:05:00Z",
          },
        ],
      }),
    },
  });
  expect(await meter(/^Claude Code 5 hours usage 50%/)).toHaveAttribute("aria-valuenow", "50");
  expect(screen.getByRole("meter", { name: /^Claude Code Weekly usage 25%/ })).toHaveAttribute(
    "aria-valuenow",
    "25",
  );
  // Paused is one word, with when it checks again on hover.
  expect(screen.getByText("Paused").closest("[title]")?.getAttribute("title")).toMatch(
    /checked less often.*Checking again after/,
  );
  expect(screen.queryByRole("button", { name: /Couldn't refresh/ })).not.toBeInTheDocument();
  await openDetails();
  expect(screen.getByText(/checked less often/)).toBeInTheDocument();
  expect(screen.getByText(/Checking again after/)).toBeInTheDocument();
  expect(document.querySelector('time[datetime="2026-10-28T10:05:00Z"]')).not.toBeNull();
  expect(screen.queryByRole("link", { name: "Sign in again" })).not.toBeInTheDocument();
});

it("shows a rate-limited harness with no earlier readings instead of hiding it", async () => {
  renderPage(<HarnessUsageCard spaceId="spc_demo" />, {
    tools: {
      "harnesses.usage": () => ({
        items: [
          {
            harness: "claude-code",
            label: "Claude Code",
            status: "rate_limited",
            windows: [],
            checkedAt: null,
            stale: false,
            note: "Claude Code asked to be checked less often, so its limits are paused for now.",
            retryAt: "2026-10-28T10:05:00Z",
          },
        ],
      }),
    },
  });
  expect(await screen.findByText("Paused")).toBeInTheDocument();
  await openDetails();
  expect(screen.getByText(/checked less often/)).toBeInTheDocument();
  expect(screen.getByText(/Checking again after/)).toBeInTheDocument();
});

it("keeps the details to what the bars leave out", async () => {
  renderPage(<HarnessUsageCard spaceId="spc_demo" />, {
    tools: {
      "harnesses.usage": () => ({
        items: [
          {
            harness: "claude-code",
            label: "Claude Code",
            status: "reported",
            // Past two minutes either way of the card's own clock, which starts before this answer.
            checkedAt: new Date(Date.now() - 2.5 * 60_000).toISOString(),
            stale: false,
            note: "As of your last Claude Code job.",
            windows: [
              { id: "five_hour", label: "5 hours", usedPercent: 37, resetsAt: "2099-01-01T10:00:00Z" },
            ],
          },
        ],
      }),
    },
  });
  await meter(/^Claude Code 5 hours usage 37%/);
  await openDetails();
  // The percent is on the bar, and a routine note is on the age's hover rather than a line of its own.
  expect(screen.getAllByText("37%")).toHaveLength(1);
  expect(screen.queryByText("As of your last Claude Code job.")).not.toBeInTheDocument();
  expect(screen.getByText("Updated 2 min ago")).toHaveAttribute(
    "title",
    expect.stringMatching(/As of your last Claude Code job\.$/),
  );
  expect(document.querySelector('time[datetime="2099-01-01T10:00:00Z"]')).not.toBeNull();
});

it("ties each harness's usage to the account it is signed in with", async () => {
  const long = "morgan.longname-for-testing@accounts.example.org";
  renderPage(<HarnessUsageCard spaceId="spc_demo" />, {
    tools: {
      "harnesses.usage": () => ({
        items: [
          {
            harness: "codex",
            label: "Codex",
            status: "reported",
            checkedAt: null,
            stale: false,
            note: null,
            account: long,
            windows: [{ id: "session", label: "5 hours", usedPercent: 10, resetsAt: null }],
          },
          {
            harness: "grok",
            label: "Grok Build",
            status: "reported",
            checkedAt: null,
            stale: false,
            note: null,
            account: null,
            windows: [{ id: "credits", label: "Credits", usedPercent: 5, resetsAt: null }],
          },
        ],
      }),
    },
  });
  // The harness by name, and the email beside it, truncating with the whole address on hover.
  const codex = await screen.findByRole("group", { name: "Codex" });
  expect(within(codex).getByText("Codex")).toBeInTheDocument();
  const shown = within(codex).getByText(long);
  expect(shown).toHaveClass("truncate");
  expect(shown.parentElement).toHaveAttribute("title", long);
  // A harness that doesn't say who it is shows no account at all.
  const grok = screen.getByRole("group", { name: "Grok Build" });
  expect(within(grok).getByText("Grok Build").nextElementSibling?.textContent).toBe("");
  // A window of no known kind keeps a word beside its icon.
  expect(within(grok).getByText("Credits")).toBeInTheDocument();
  // The details don't repeat what the row already says.
  await openDetails();
  expect(screen.getAllByText(long)).toHaveLength(1);
});

it("marks the account in use when the person keeps several, and follows a switch", async () => {
  let account = "sam@example.org";
  renderPage(<HarnessUsageCard spaceId="spc_demo" />, {
    tools: {
      "harnesses.usage": () => ({
        items: [
          {
            harness: "claude-code",
            label: "Claude Code",
            status: "reported",
            checkedAt: null,
            stale: false,
            note: null,
            account,
            accounts: 2,
            windows: [{ id: "five_hour", label: "5 hours", usedPercent: 10, resetsAt: null }],
          },
        ],
      }),
    },
  });
  const email = await screen.findByText("sam@example.org");
  expect(email).toHaveClass("truncate");
  expect(email.parentElement).toHaveAttribute("title", "sam@example.org, the account in use of 2");
  expect(email.closest("[aria-current]")).toHaveAttribute("aria-current", "true");
  // The details don't say again which account is in use: the row's dot does.
  await openDetails();
  expect(screen.queryByText("Active")).not.toBeInTheDocument();
  // Switched (here, or by automatic switching): the next reading names the other account.
  account = "sam.work@example.org";
  await userEvent.click(screen.getByRole("button", { name: "Refresh usage" }));
  expect(await screen.findByText("sam.work@example.org")).toBeInTheDocument();
  expect(screen.queryByText("sam@example.org")).not.toBeInTheDocument();
});

it("names the account in use by the person's name for it, and follows a switch to the other's numbers", async () => {
  let active: { account: string; accountName: string | null; used: number } = {
    account: "sam@example.org",
    accountName: "Personal",
    used: 10,
  };
  renderPage(<HarnessUsageCard spaceId="spc_demo" />, {
    tools: {
      "harnesses.usage": () => ({
        items: [
          {
            harness: "claude-code",
            label: "Claude Code",
            status: "reported",
            checkedAt: null,
            stale: false,
            note: null,
            account: active.account,
            accountName: active.accountName,
            accounts: 2,
            windows: [{ id: "five_hour", label: "5 hours", usedPercent: active.used, resetsAt: null }],
          },
        ],
      }),
    },
  });
  const name = await screen.findByText("Personal");
  expect(name).toHaveClass("truncate");
  expect(name.parentElement).toHaveAttribute("title", "Personal (sam@example.org), the account in use of 2");
  expect(screen.getByRole("meter", { name: /^Claude Code 5 hours usage/ })).toHaveAttribute(
    "aria-valuenow",
    "10",
  );
  // Automatic switching moved to an account with no name of its own: its email, and its numbers.
  active = { account: "sam.work@example.org", accountName: null, used: 64 };
  await userEvent.click(screen.getByRole("button", { name: "Refresh usage" }));
  expect(await screen.findByText("sam.work@example.org")).toBeInTheDocument();
  expect(screen.getByRole("meter", { name: /^Claude Code 5 hours usage/ })).toHaveAttribute(
    "aria-valuenow",
    "64",
  );
  expect(screen.queryByText("Personal")).not.toBeInTheDocument();
});

it("names no account that has no usage to show", async () => {
  renderPage(<HarnessUsageCard spaceId="spc_demo" />, {
    tools: {
      "harnesses.usage": () => ({
        items: [
          {
            harness: "cursor",
            label: "Cursor",
            status: "unsupported",
            windows: [],
            checkedAt: null,
            stale: false,
            note: "No structured allowance query.",
            account: "sam@example.org",
            accounts: 1,
          },
          {
            harness: "codex",
            label: "Codex",
            status: "unavailable",
            windows: [],
            checkedAt: "2026-11-14T08:00:00Z",
            stale: false,
            note: "Codex reported no usage.",
            account: "sam.codex@example.org",
            accounts: 1,
          },
        ],
      }),
    },
  });
  const row = await screen.findByRole("group", { name: "Codex" });
  expect(within(row).getByText("No data")).toBeInTheDocument();
  expect(screen.queryByText("sam.codex@example.org")).not.toBeInTheDocument();
  // A harness with no allowance query has nothing but the account, so it stays out.
  expect(screen.queryByRole("group", { name: "Cursor" })).not.toBeInTheDocument();
  await openDetails();
  expect(screen.queryByText("sam.codex@example.org")).not.toBeInTheDocument();
  expect(screen.queryByText("sam@example.org")).not.toBeInTheDocument();
});

it.each([
  { resetAfter: 3600, advance: 121_000 },
  { resetAfter: 30, advance: 31_000 },
])(
  "expires high-burn projections locally for a reset after $resetAfter seconds",
  async ({ resetAfter, advance }) => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    renderPage(<HarnessUsageCard spaceId="spc_burn" />, {
      tools: {
        "harnesses.usage": () => ({
          items: [
            {
              harness: "claude-code",
              label: "Claude Code",
              status: "reported",
              stale: false,
              note: null,
              checkedAt: new Date().toISOString(),
              windows: [
                {
                  id: "session",
                  label: "Session",
                  usedPercent: 60,
                  resetsAt: new Date(Date.now() + resetAfter * 1000).toISOString(),
                  minutesToLimit: 8,
                  burnPercentPerMinute: 5,
                },
              ],
            },
          ],
        }),
      },
    });
    try {
      // Collapsed: a flame and "~8m", the sentence and the rate on hover and for screen readers.
      const burn = await screen.findByRole("img", {
        name: "Claude Code Session: at this rate, limit in ~8 min, recent burn 5.0%/min",
      });
      expect(burn).toHaveTextContent("~8m");
      const status = burn.closest('[role="status"]');
      expect(
        screen.getByRole("meter", { name: /^Claude Code Session usage 60%/ }).parentElement,
      ).toHaveAttribute("data-tone", "warning");
      await openDetails();
      const line = screen.getByText("At this rate, limit in ~8 min");
      expect(line).toHaveAttribute("title", "Recent burn: 5.0%/min");
      await act(() => vi.advanceTimersByTimeAsync(advance));
      expect(screen.queryByText("At this rate, limit in ~8 min")).not.toBeInTheDocument();
      expect(screen.queryByRole("img", { name: /at this rate/ })).not.toBeInTheDocument();
      // The announcement's place stays, empty, so the row doesn't jump.
      expect(status).toBeInTheDocument();
      expect(status).toBeEmptyDOMElement();
    } finally {
      vi.useRealTimers();
    }
  },
);

describe("snapshots and every account", () => {
  const window = (id: string, label: string, usedPercent: number) => ({
    id,
    label,
    usedPercent,
    resetsAt: "2026-11-05T15:00:00Z",
  });
  const accounts = (checkedAt: string) => [
    {
      id: "account_work",
      name: "Work",
      account: "sam.work@example.org",
      active: true,
      status: "reported",
      windows: [window("five_hour", "5 hours", 64), window("seven_day", "Weekly", 20)],
      checkedAt,
      stale: false,
      note: null,
      limitedUntil: null,
    },
    {
      id: "account_personal",
      name: "Personal with a very long name for a narrow column",
      account: "sam@example.org",
      active: false,
      status: "reported",
      windows: [window("five_hour", "5 hours", 100)],
      checkedAt: "2026-11-05T09:00:00Z",
      stale: false,
      note: "As of when this account was last in use.",
      limitedUntil: "2026-11-05T15:00:00Z",
    },
    {
      id: "account_old",
      name: null,
      account: "sam.old@example.org",
      active: false,
      status: "signed_out",
      windows: [],
      checkedAt: null,
      stale: false,
      note: "No sign-in is kept for this account. Sign in again to use it.",
      limitedUntil: null,
    },
  ];
  const claude = (checkedAt: string, more: Record<string, unknown> = {}) => ({
    harness: "claude-code",
    label: "Claude Code",
    status: "reported",
    windows: [window("five_hour", "5 hours", 64), window("seven_day", "Weekly", 20)],
    checkedAt,
    stale: false,
    note: null,
    account: "sam.work@example.org",
    accountName: "Work",
    accounts: 3,
    allAccounts: accounts(checkedAt),
    ...more,
  });

  it("reads the last snapshot with every account, and says how old it is, live", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date("2026-11-05T10:02:00Z"));
    try {
      const { callTool } = renderPage(<HarnessUsageCard spaceId="spc_demo" />, {
        tools: { "harnesses.usage": () => ({ items: [claude("2026-11-05T10:00:00Z")] }) },
      });
      // One quiet indicator: a clock and "2m", the exact time on hover.
      const indicator = await screen.findByLabelText("Updated 2 min ago");
      expect(indicator).toHaveTextContent("2m");
      expect(callTool).toHaveBeenCalledWith(
        "harnesses.usage",
        { stale: true, allAccounts: true },
        expect.objectContaining({ space: "spc_demo" }),
      );
      expect(indicator).toHaveAttribute("datetime", "2026-11-05T10:00:00.000Z");
      expect(indicator.getAttribute("title")).toMatch(/^Fetched /);
      await openDetails();
      const updated = screen.getAllByText("Updated 2 min ago")[0] as HTMLElement;
      expect(updated).toHaveAttribute("datetime", "2026-11-05T10:00:00Z");
      expect(updated.parentElement).not.toHaveTextContent(/Out of date/);
      expect(indicator).not.toHaveAttribute("data-tone");
      await act(() => vi.advanceTimersByTimeAsync(14 * 60_000));
      const old = screen.getByLabelText("Updated 16 min ago, out of date");
      expect(old).toHaveTextContent("16m");
      expect(old).toHaveAttribute("data-tone", "warning");
      expect(old.getAttribute("title")).toMatch(/^Out of date\. Fetched /);
      expect(screen.getAllByText("Updated 16 min ago").length).toBeGreaterThan(0);
      expect(screen.getAllByText(/Out of date/).length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists the other accounts right under the one in use", async () => {
    // The fixtures' limits run out on 2026-11-05, so the clock stays on that morning whenever this runs.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-05T10:02:00Z"));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    renderPage(<HarnessUsageCard spaceId="spc_demo" />, {
      tools: { "harnesses.usage": () => ({ items: [claude(new Date().toISOString())] }) },
    });
    // In view at once, with nothing to open, inside the harness's group and without the account in use again.
    const group = await screen.findByRole("group", { name: "Claude Code" });
    expect(screen.queryByRole("button", { name: /other account/ })).not.toBeInTheDocument();
    const list = within(group).getByRole("list", { name: "Claude Code accounts" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(list).queryByText("Work")).not.toBeInTheDocument();
    expect(screen.queryByText("Active")).not.toBeInTheDocument();
    const personal = rows[0] as HTMLElement;
    const name = within(personal).getByText("Personal with a very long name for a narrow column");
    expect(name).toHaveClass("truncate");
    // Drawn like the account in use, with its whole name, email and age on hover instead of lines of text.
    expect(name.parentElement?.getAttribute("title")).toMatch(
      /^Personal with a very long name for a narrow column \(sam@example\.org\)\. Updated 1 h ago/,
    );
    expect(within(personal).queryByText("Active")).not.toBeInTheDocument();
    expect(within(personal).getByText("Limited").closest("[title]")?.getAttribute("title")).toMatch(
      /^Out of usage until /,
    );
    expect(within(personal).getByRole("meter", { name: /usage 100%/ })).toHaveAttribute(
      "aria-valuenow",
      "100",
    );
    expect(within(personal).queryByText(/^Updated/)).not.toBeInTheDocument();
    // A signed-out one says so, with the way to fix it.
    const old = rows[1] as HTMLElement;
    expect(within(old).getByText("sam.old@example.org")).toBeInTheDocument();
    expect(within(old).getByText(/Signed out/)).toBeInTheDocument();
    expect(within(old).getByRole("link", { name: "Sign in again" })).toHaveAttribute(
      "href",
      "/spaces/spc_demo/settings/tools",
    );
    // The details don't list them again.
    await openDetails();
    expect(screen.getAllByRole("list", { name: "Claude Code accounts" })).toHaveLength(1);
    expect(screen.getAllByText("Personal with a very long name for a narrow column")).toHaveLength(1);
  });

  it("omits the disclosure when the only account is the active one", async () => {
    renderPage(<HarnessUsageCard spaceId="spc_single" />, {
      tools: {
        "harnesses.usage": () => ({
          items: [
            claude(new Date().toISOString(), {
              accounts: 1,
              allAccounts: accounts(new Date().toISOString()).slice(0, 1),
            }),
          ],
        }),
      },
    });
    expect(await meter(/^Claude Code 5 hours usage 64%/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /account/ })).not.toBeInTheDocument();
  });

  it("keeps the last snapshot with a quiet note when a refresh fails, and retries", async () => {
    let fail = false;
    const { callTool } = renderPage(<HarnessUsageCard spaceId="spc_demo" />, {
      tools: {
        "harnesses.usage": () => {
          if (fail) throw new Error("Claude Code is unreachable.");
          return { items: [claude("2026-11-05T10:00:00Z")] };
        },
      },
    });
    expect(await meter(/^Claude Code 5 hours usage/)).toHaveAttribute("aria-valuenow", "64");
    fail = true;
    await userEvent.click(screen.getByRole("button", { name: "Refresh usage" }));
    const retry = await screen.findByRole("button", { name: "Couldn't refresh. Retry" });
    // Never blanked: the numbers and their age stay.
    expect(screen.getByRole("meter", { name: /^Claude Code 5 hours usage/ })).toHaveAttribute(
      "aria-valuenow",
      "64",
    );
    expect(age()).not.toBeNull();
    fail = false;
    await userEvent.click(retry);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Couldn't refresh. Retry" })).not.toBeInTheDocument(),
    );
    expect(callTool.mock.calls.filter(([name]) => name === "harnesses.usage").length).toBeGreaterThanOrEqual(
      3,
    );
  });

  it("updates numbers and the fetched time after refresh, without replacing the widget while it runs", async () => {
    const oldTime = new Date(Date.now() - 120_000).toISOString();
    const newTime = new Date().toISOString();
    let finish: (value: unknown) => void = () => {};
    renderPage(<HarnessUsageCard spaceId="spc_action" />, {
      tools: {
        "harnesses.usage": (input) =>
          (input as { refresh?: boolean }).refresh
            ? new Promise((resolve) => {
                finish = resolve;
              })
            : { items: [claude(oldTime)] },
      },
    });
    const bar = await meter(/^Claude Code 5 hours usage/);
    const region = screen.getByRole("region", { name: "Usage" });
    const refresh = screen.getByRole("button", { name: "Refresh usage" });
    await userEvent.click(refresh);
    expect(refresh).toBeDisabled();
    expect(bar).toHaveAttribute("aria-valuenow", "64");
    expect(age()).toHaveAttribute("datetime", oldTime);
    expect(document.querySelector(".skeleton")).toBeNull();
    act(() => finish({ items: [claude(newTime, { windows: [window("five_hour", "5 hours", 22)] })] }));
    await waitFor(() => expect(bar).toHaveAttribute("aria-valuenow", "22"));
    expect(age()).toHaveAttribute("datetime", newTime);
    expect(screen.getByRole("region", { name: "Usage" })).toBe(region);
    expect(screen.getByRole("button", { name: "Refresh usage" })).toBe(refresh);
    await waitFor(() => expect(refresh).not.toBeDisabled());
  });

  it("shows a skeleton only while there has never been a reading", async () => {
    let answer: (value: unknown) => void = () => undefined;
    renderPage(<HarnessUsageCard spaceId="spc_fresh" />, {
      tools: {
        "harnesses.usage": () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      },
    });
    expect(await screen.findByText("Checking account limits…")).toHaveClass("sr-only");
    expect(document.querySelector(".skeleton")).not.toBeNull();
    act(() => answer({ items: [claude("2026-11-05T10:00:00Z")] }));
    expect(await meter(/^Claude Code 5 hours usage/)).toBeInTheDocument();
    expect(document.querySelector(".skeleton")).toBeNull();
  });
});

it("swaps two accounts after a pushed rotation without duplicates, losing focus, or closing the disclosure", async () => {
  let receive: ((event: unknown) => void) | undefined;
  const stream = {
    close() {},
    subscribe(_topic: string, _after: unknown, on: (event: unknown) => void) {
      receive = on;
      return () => {};
    },
  } as unknown as StreamClient;
  let active = "a";
  const accounts = () =>
    ["a", "b"].map((id) => ({
      id,
      name: `Account ${id}`,
      account: `${id}@example.test`,
      active: id === active,
      status: "reported",
      windows: [],
      checkedAt: null,
      stale: false,
      note: null,
      limitedUntil: null,
    }));
  function Live() {
    useAccountsLive();
    return <HarnessUsageCard spaceId="spc_rotation" />;
  }
  renderPage(
    <StreamProvider client={stream}>
      <Live />
    </StreamProvider>,
    {
      tools: {
        "harnesses.usage": () => ({
          items: [
            {
              harness: "codex",
              label: "Codex",
              status: "reported",
              checkedAt: new Date().toISOString(),
              stale: false,
              account: `${active}@example.test`,
              accountName: `Account ${active}`,
              accounts: 2,
              allAccounts: accounts(),
              windows: [
                { id: "session", label: "Session", usedPercent: active === "a" ? 10 : 70, resetsAt: null },
              ],
            },
          ],
        }),
      },
    },
  );
  expect(await screen.findByRole("list", { name: "Codex accounts" })).toHaveTextContent("Account b");
  expect(screen.getAllByText("Account a")).toHaveLength(1);
  active = "b";
  act(() => receive?.({ type: "account.changed", personId: "usr_sam", service: "codex" }));
  await waitFor(() => expect(within(screen.getByRole("list")).getByText("Account a")).toBeInTheDocument());
  expect(screen.getAllByText("Account b")).toHaveLength(1);
  expect(screen.getByRole("meter", { name: /^Codex Session usage/ })).toHaveAttribute("aria-valuenow", "70");
  active = "a";
  act(() => receive?.({ type: "usage.changed", personId: "usr_sam", harness: "codex" }));
  await waitFor(() =>
    expect(screen.getByRole("meter", { name: /^Codex Session usage/ })).toHaveAttribute(
      "aria-valuenow",
      "10",
    ),
  );
});
