import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { Outlet } from "react-router";
import { describe, expect, it } from "vitest";
import { DirectorAutomationReviews } from "../director/DirectorAutomationReviews";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { AutomationDetail, fileNameOf, NewAutomation } from "./AutomationDetail";

const definition = {
  version: 1,
  name: "Weekly report",
  enabled: true,
  trigger: { schedule: "0 8 * * MON", timezone: "Europe/Dublin" },
  action: { type: "job", harness: "pi", instruction: "Build the report." },
  run: {
    as: "space",
    overlap: "skip",
    missed: "run_once",
    timeout_minutes: 60,
    on_approval: "wait",
    retries: 0,
  },
  notify: { on: ["failure"], to: ["admins"] },
};

const view = (over: Record<string, unknown> = {}) => ({
  id: "a1",
  file: "weekly-report",
  name: "Weekly report",
  description: null,
  enabled: true,
  status: "active",
  statusReason: null,
  triggerSummary: "Every Monday at 8:00, Europe/Dublin",
  triggerKind: "schedule",
  actionType: "job",
  runAs: "space",
  consented: null,
  nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
  lastRunAt: null,
  lastRunStatus: null,
  webhookPath: null,
  hasWebhookSecret: false,
  definition,
  ...over,
});

const run = (over: Record<string, unknown>) => ({
  id: "r1",
  automationId: "a1",
  trigger: "schedule",
  scheduledFor: null,
  startedAt: new Date().toISOString(),
  endedAt: null,
  status: "succeeded",
  reason: null,
  exitCode: null,
  attempt: 1,
  jobId: null,
  outputBlobId: null,
  outputTail: null,
  ...over,
});

const harnesses = () => ({
  items: [
    {
      id: "pi",
      label: "pi",
      installed: true,
      loginFlow: "none",
      logins: [],
      permissionMode: "ask",
      permissionModes: [],
      capabilities: { anyModel: false, steering: true, images: true, nativeSkills: false },
    },
  ],
});

const base = {
  "harnesses.list": harnesses,
  "jobs.list": () => ({ items: [], next: null }),
  "models.list": () => ({ items: [], hostedModels: { available: true } }),
  "reaching.address": () => ({ url: "https://sam-studio.tunnel.example.org", source: "tunnel" }),
};

function detail(tools: Record<string, (input: unknown) => unknown>) {
  return renderPage(<AutomationDetail />, {
    tools: { ...base, ...tools },
    routes: [
      {
        element: <Outlet context={marketing} />,
        children: [{ path: "/spaces/:spaceId/automations/:automationId", element: <AutomationDetail /> }],
      },
    ],
    path: "/spaces/spc_marketing/automations/a1",
  });
}

const pending = view({
  runAs: "sam",
  consented: false,
  status: "needs_consent",
  consentRevision: "reviewed",
});
const allow = { name: "Allow to run as me" };

describe("Automation consent", () => {
  it("lets the named person approve directly on the linked detail page", async () => {
    let approved = false;
    const { callTool } = detail({
      "automations.list": () => ({ items: [approved ? view() : pending] }),
      "automations.runs": () => ({ items: [], next: null }),
      "automations.consent": () => {
        approved = true;
        return view();
      },
    });
    await userEvent.click(await screen.findByRole("button", allow));
    expect(callTool).toHaveBeenCalledWith(
      "automations.consent",
      { id: "a1", grant: true, revision: "reviewed" },
      { space: marketing.id },
    );
    await waitFor(() => expect(screen.queryByRole("button", allow)).toBeNull());
  });

  it("shows a different member's waiting reason without offering approval", async () => {
    detail({
      "automations.list": () => ({ items: [{ ...pending, runAs: "lee", statusReason: "Waiting for Lee" }] }),
      "automations.runs": () => ({ items: [], next: null }),
    });
    expect(await screen.findByText("Waiting for Lee")).toBeInTheDocument();
    expect(screen.queryByRole("button", allow)).toBeNull();
  });

  it("reviews only my pending action inside Director and decides in the target space", async () => {
    const { callTool } = renderPage(
      <DirectorAutomationReviews
        spaces={[
          {
            id: marketing.id,
            name: "Marketing",
            status: "running",
            resources: [{ kind: "automations", id: "a1", name: "Weekly report", status: "needs_consent" }],
            more: [],
            unavailable: [],
          },
        ]}
      />,
      {
        tools: {
          "automations.list": () => ({
            items: [pending, { ...pending, id: "a2", name: "Other", runAs: "lee" }],
          }),
          "automations.consent": () => view(),
        },
      },
    );
    expect(await screen.findByRole("link", { name: "Weekly report" })).toHaveAttribute(
      "href",
      "/spaces/spc_marketing/automations/a1",
    );
    expect(screen.queryByText("Other")).toBeNull();
    await userEvent.click(screen.getByText("Review schedule and action"));
    expect(screen.getByText("Build the report.")).toBeVisible();
    await userEvent.click(screen.getByRole("button", allow));
    expect(callTool).toHaveBeenCalledWith(
      "automations.consent",
      { id: "a1", grant: true, revision: "reviewed" },
      { space: marketing.id },
    );
  });
});

describe("AutomationDetail", () => {
  it("shows the trigger, next run and the action, and the run history with its count; a run opens its job", async () => {
    detail({
      "automations.list": () => ({ items: [view()] }),
      "automations.runs": () => ({
        items: [run({ id: "r1", jobId: "job_1" }), run({ id: "r2", status: "running", jobId: "job_2" })],
        next: null,
      }),
    });
    expect(await screen.findByRole("heading", { name: "Weekly report" })).toBeInTheDocument();
    expect(screen.getByText("Every Monday at 8:00, Europe/Dublin")).toBeInTheDocument();
    expect(screen.getByText("Build the report.")).toBeInTheDocument();
    expect(await screen.findByText("2 runs")).toBeInTheDocument();
    const history = screen.getByRole("list", { name: "Run history" });
    const links = within(history).getAllByRole("link");
    expect(links[0]).toHaveAttribute("href", "/spaces/spc_marketing/jobs/job_1");
    expect(within(links[1] as HTMLElement).getByText("Watch live")).toBeInTheDocument();
  });

  it("says when the job it continues was deleted", async () => {
    detail({
      "automations.list": () => ({
        items: [
          view({
            definition: { ...definition, action: { type: "job", job_id: "job_gone", instruction: "Go." } },
          }),
        ],
      }),
      "automations.runs": () => ({ items: [], next: null }),
      "jobs.get": () => new ApiError("not_found", "That job doesn't exist in this space."),
    });
    expect(await screen.findByText("Target job deleted")).toBeInTheDocument();
    expect(screen.getByText("No runs recorded yet.")).toBeInTheDocument();
  });

  it("edits the timing and saves only what the form owns", async () => {
    const { callTool } = detail({
      "automations.list": () => ({ items: [view()] }),
      "automations.runs": () => ({ items: [], next: null }),
      "automations.update": () => view(),
    });
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const time = screen.getByLabelText("Clock time");
    await userEvent.clear(time);
    await userEvent.type(time, "09:30");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(callTool).toHaveBeenCalledWith(
      "automations.update",
      expect.objectContaining({
        id: "a1",
        changes: expect.objectContaining({
          trigger: { schedule: "30 9 * * MON", timezone: "Europe/Dublin" },
          run: { overlap: "skip", missed: "run_once", timeout_minutes: 60 },
        }),
      }),
      expect.anything(),
    );
  });

  it("makes no secret of its own when a sender that checks its own way is saved without one", async () => {
    const hook = view({
      triggerKind: "webhook",
      triggerSummary: "When its webhook is called",
      webhookPath: "/hooks/spc_marketing/a1",
      hasWebhookSecret: false,
      definition: {
        ...definition,
        trigger: { webhook: true, verify: { kind: "hmac", header: "X-Desk-Signature" } },
      },
    });
    const { callTool } = detail({
      "automations.list": () => ({ items: [hook] }),
      "automations.runs": () => ({ items: [], next: null }),
      "automations.update": () => hook,
      "automations.rotateSecret": () => ({ secret: "tp_hook_abc", path: "/hooks/spc_marketing/a1" }),
    });
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("automations.update", expect.anything(), expect.anything()),
    );
    expect(callTool).not.toHaveBeenCalledWith(
      "automations.rotateSecret",
      expect.anything(),
      expect.anything(),
    );
    expect(screen.getByText(/Paste the sender's secret/)).toBeInTheDocument();
  });

  it("shows the webhook address and makes a new secret once", async () => {
    const { callTool } = detail({
      "automations.list": () => ({
        items: [
          view({
            triggerKind: "webhook",
            triggerSummary: "When its webhook is called",
            webhookPath: "/hooks/spc_marketing/a1",
            hasWebhookSecret: true,
            definition: { ...definition, trigger: { webhook: true } },
          }),
        ],
      }),
      "automations.runs": () => ({ items: [], next: null }),
      "automations.rotateSecret": () => ({ secret: "tp_hook_abc", path: "/hooks/spc_marketing/a1" }),
    });
    expect(
      await screen.findByText("https://sam-studio.tunnel.example.org/hooks/spc_marketing/a1"),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "New secret" }));
    await userEvent.click(await screen.findByRole("button", { name: "Make a new secret" }));
    expect(await screen.findByText("tp_hook_abc")).toBeInTheDocument();
    expect(callTool).toHaveBeenCalledWith("automations.rotateSecret", { id: "a1" }, expect.anything());
  });

  it("says how a sender that signs its own way calls it, and stores the sender's secret without showing it", async () => {
    const { callTool } = detail({
      "automations.list": () => ({
        items: [
          view({
            triggerKind: "webhook",
            triggerSummary: "When its webhook is called, one job per conversation.id",
            webhookPath: "/hooks/spc_marketing/a1",
            hasWebhookSecret: false,
            definition: {
              ...definition,
              trigger: {
                webhook: true,
                group_by: "conversation.id, id",
                verify: { kind: "hmac", header: "X-Desk-Signature", algorithm: "sha1", encoding: "base64" },
              },
            },
          }),
        ],
      }),
      "automations.runs": () => ({ items: [], next: null }),
      "automations.setWebhookSecret": () => ({ ok: true, path: "/hooks/spc_marketing/a1" }),
    });
    expect(await screen.findByText(/X-Desk-Signature: <SHA1 HMAC of the body, base64>/)).toBeInTheDocument();
    expect(screen.getByText(/Paste the sender's secret/)).toBeInTheDocument();
    expect(screen.getByText(/Calls with the same conversation.id, id continue one job/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Use the sender's secret" }));
    await userEvent.type(await screen.findByLabelText("The sender's secret"), "desk-signing-key");
    await userEvent.click(screen.getByRole("button", { name: "Save secret" }));
    expect(callTool).toHaveBeenCalledWith(
      "automations.setWebhookSecret",
      { id: "a1", secret: "desk-signing-key" },
      expect.anything(),
    );
    expect(screen.queryByText("desk-signing-key")).not.toBeInTheDocument();
  });
});

describe("NewAutomation", () => {
  it("creates an automation from the form", async () => {
    const { callTool } = renderPage(<NewAutomation />, {
      tools: {
        ...base,
        "automations.create": () => ({ ...view(), webhookSecret: null }),
        "automations.list": () => ({ items: [] }),
      },
    });
    await userEvent.type(await screen.findByLabelText("Name"), "Weekly report");
    await userEvent.type(screen.getByLabelText("Instruction"), "Build the report.");
    await userEvent.click(screen.getByRole("button", { name: "Create automation" }));
    expect(callTool).toHaveBeenCalledWith(
      "automations.create",
      expect.objectContaining({
        file: "weekly-report",
        definition: expect.objectContaining({
          name: "Weekly report",
          action: { type: "job", instruction: "Build the report." },
        }),
      }),
      expect.anything(),
    );
  });

  it("stores a harness's own model and its options in the job action", async () => {
    const claude = {
      id: "claude-code",
      label: "Claude Code",
      installed: true,
      loginFlow: "none",
      logins: [],
      permissionMode: "ask",
      permissionModes: [],
      capabilities: { anyModel: false, steering: true, images: true, nativeSkills: false },
    };
    const { callTool } = renderPage(<NewAutomation />, {
      tools: {
        ...base,
        "harnesses.list": () => ({ items: [claude] }),
        "harnesses.models": () => ({
          harness: "claude-code",
          items: [
            { id: "default", label: "Default", isDefault: true, options: [] },
            {
              id: "opus",
              label: "Opus",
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
          source: "catalogue",
          note: null,
        }),
        "automations.create": () => ({ ...view(), webhookSecret: null }),
        "automations.list": () => ({ items: [] }),
      },
    });
    await userEvent.type(await screen.findByLabelText("Name"), "Weekly report");
    await userEvent.type(screen.getByLabelText("Instruction"), "Build the report.");
    await userEvent.click(screen.getByRole("combobox", { name: "Harness" }));
    await userEvent.click(await screen.findByRole("option", { name: "Claude Code" }));
    await userEvent.click(await screen.findByRole("button", { name: /^Model:/ }));
    await userEvent.click(await screen.findByRole("radio", { name: "Opus" }));
    await userEvent.click(await screen.findByRole("radio", { name: "Low" }));
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Create automation" }));
    expect(callTool).toHaveBeenCalledWith(
      "automations.create",
      expect.objectContaining({
        definition: expect.objectContaining({
          action: {
            type: "job",
            harness: "claude-code",
            model: "opus",
            model_options: { effort: "low" },
            instruction: "Build the report.",
          },
        }),
      }),
      expect.anything(),
    );
  });

  it("explains what is missing instead of sending", async () => {
    const { callTool } = renderPage(<NewAutomation />, { tools: base });
    await userEvent.click(await screen.findByRole("button", { name: "Create automation" }));
    expect(await screen.findByText("Give it a name.")).toBeInTheDocument();
    expect(callTool).not.toHaveBeenCalledWith("automations.create", expect.anything(), expect.anything());
  });

  it("turns a name into a file name", () => {
    expect(fileNameOf("Weekly customer report!")).toBe("weekly-customer-report");
    expect(fileNameOf("???")).toBe("");
  });
});
