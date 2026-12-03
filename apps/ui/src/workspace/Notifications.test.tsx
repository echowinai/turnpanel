import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { notificationTools } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { NotificationsPage } from "./Notifications";

type Rule = notificationTools.NotificationRule;

const KINDS = [
  {
    id: "automation.failed",
    label: "An automation failed",
    group: "automation_failed",
    priority: "important",
    spaceId: null,
    custom: false,
  },
  {
    id: "job.needs_approval",
    label: "A job needs your approval",
    group: "needs_you",
    priority: "urgent",
    spaceId: null,
    custom: false,
  },
  {
    id: "security.sign_in",
    label: "A new sign-in",
    group: "security",
    priority: "urgent",
    spaceId: null,
    custom: false,
  },
  {
    id: `custom:${marketing.id}:deploy.finished`,
    label: "A deploy finished",
    group: "agent",
    priority: "info",
    spaceId: marketing.id,
    custom: true,
  },
];

function show(initial: Rule[] = [], emailUnavailable: string | null = null) {
  let rules = [...initial];
  const prefs = () => ({ rules, quietHours: null, popups: true, emailUnavailable });
  return renderPage(<NotificationsPage />, {
    tools: {
      "notifications.preferences.get": prefs,
      "notifications.preferences.set": (input) => {
        const { rule, clear } = input as {
          rule?: Partial<Rule> & { kind: string; priority?: Rule["priority"] };
          clear?: { kind: string; priority: Rule["priority"] };
        };
        if (rule) {
          const priority = rule.priority ?? "*";
          const old = rules.find((r) => r.kind === rule.kind && r.priority === priority);
          const next = { enabled: true, push: false, email: false, ...old, ...rule, priority };
          rules = [...rules.filter((r) => r !== old), next];
        }
        if (clear) rules = rules.filter((r) => !(r.kind === clear.kind && r.priority === clear.priority));
        return prefs();
      },
      "notifications.kinds": () => ({ items: KINDS }),
      "spaces.list": () => ({ items: [marketing] }),
      "push.list": () => ({ items: [] }),
    },
  });
}

const sets = (callTool: ReturnType<typeof show>["callTool"]) =>
  callTool.mock.calls.filter(([name]) => name === "notifications.preferences.set").map(([, input]) => input);

describe("notification settings", () => {
  it("shows each priority's defaults, and a switch there writes a rule for every kind at that priority", async () => {
    const { callTool } = show();
    const urgentEmail = await screen.findByRole("switch", { name: "Urgent: email" });
    expect(urgentEmail).toBeChecked();
    expect(screen.getByRole("switch", { name: "Info: push" })).not.toBeChecked();
    expect(screen.getByRole("switch", { name: "Important: push" })).toBeChecked();
    await userEvent.click(urgentEmail);
    await waitFor(() =>
      expect(sets(callTool)).toEqual([{ rule: { kind: "*", priority: "urgent", email: false } }]),
    );
    await waitFor(() => expect(screen.getByRole("switch", { name: "Urgent: email" })).not.toBeChecked());
  });

  it("lists kinds under their groups, TurnPanel's first, then custom ones under their space", async () => {
    show();
    const headings = (await screen.findAllByRole("heading", { level: 3 })).map((h) => h.textContent);
    expect(headings).toEqual(["Needs you", "Automations", "Security", "From agents in Marketing"]);
    expect(screen.getByText("deploy.finished", { exact: false })).toBeInTheDocument();
  });

  it("turns one kind's push off with a rule for that kind", async () => {
    const { callTool } = show();
    const push = await screen.findByRole("switch", { name: "An automation failed: push" });
    // Important comes by push unless the person says otherwise.
    expect(push).toBeChecked();
    await userEvent.click(push);
    await waitFor(() =>
      expect(sets(callTool)).toEqual([{ rule: { kind: "automation.failed", priority: "*", push: false } }]),
    );
    await userEvent.click(screen.getByRole("switch", { name: "An automation failed: on" }));
    await waitFor(() =>
      expect(sets(callTool)[1]).toEqual({
        rule: { kind: "automation.failed", priority: "*", enabled: false },
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "An automation failed: push" })).toBeDisabled(),
    );
  });

  it("adds a rule for one priority of a kind and removes it again", async () => {
    const { callTool } = show();
    await userEvent.click(await screen.findByRole("button", { name: "More for An automation failed" }));
    // Urgent is offered first, with push and email as urgent has them.
    const add = await screen.findByRole("button", { name: "Add rule" });
    const row = add.parentElement as HTMLElement;
    expect(within(row).getByRole("checkbox", { name: "Push" })).toBeChecked();
    expect(within(row).getByRole("checkbox", { name: "Email" })).toBeChecked();
    await userEvent.click(add);
    await waitFor(() =>
      expect(sets(callTool)).toEqual([
        { rule: { kind: "automation.failed", priority: "urgent", enabled: true, push: true, email: true } },
      ]),
    );
    const list = await screen.findByRole("list", { name: "An automation failed: rules by priority" });
    expect(within(list).getByText("When urgent")).toBeInTheDocument();
    await userEvent.click(
      within(list).getByRole("button", { name: "Remove: An automation failed when urgent" }),
    );
    await waitFor(() =>
      expect(sets(callTool)[1]).toEqual({ clear: { kind: "automation.failed", priority: "urgent" } }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("list", { name: "An automation failed: rules by priority" }),
      ).not.toBeInTheDocument(),
    );
  });

  it("resets a kind to the defaults by clearing its own rule", async () => {
    const { callTool } = show([
      { kind: "automation.failed", priority: "*", enabled: true, push: false, email: false },
    ]);
    expect(await screen.findByRole("switch", { name: "An automation failed: push" })).not.toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "More for An automation failed" }));
    await userEvent.click(await screen.findByRole("button", { name: "Reset to defaults" }));
    await waitFor(() =>
      expect(sets(callTool)).toEqual([{ clear: { kind: "automation.failed", priority: "*" } }]),
    );
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "An automation failed: push" })).toBeChecked(),
    );
  });

  it("keeps security email on, and locked", async () => {
    show();
    const security = await screen.findByRole("switch", { name: "A new sign-in: email" });
    expect(security).toBeChecked();
    expect(security).toBeDisabled();
  });

  it("turns email off everywhere with the reason when it can't be sent", async () => {
    show([], "Email isn't set up for this organization.");
    expect(await screen.findByText("Email isn't set up for this organization.")).toBeInTheDocument();
    for (const name of ["Urgent: email", "An automation failed: email", "A new sign-in: email"]) {
      const sw = await screen.findByRole("switch", { name });
      expect(sw).not.toBeChecked();
      expect(sw).toBeDisabled();
    }
  });
});
