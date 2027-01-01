import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { RequestCard, type RequestHost } from "./RequestCard";
import type { Item } from "./transcript";

type Request = Extract<Item, { type: "request" }>;

const app: Request = {
  type: "request",
  key: "r:apr_1",
  requestId: "apr_1",
  request: {
    kind: "app_install",
    appId: "app_reading",
    name: "Reading tracker",
    version: "0.2.0",
    updated: true,
    manifestHash: "hash-1",
    capabilities: [
      { capability: "storage", description: "Keep its own data", added: false },
      {
        capability: "net:https://api.example.org",
        description: "Fetch pages from https://api.example.org",
        added: true,
      },
    ],
  },
};

const automation: Request = {
  type: "request",
  key: "r:apr_2",
  requestId: "apr_2",
  request: {
    kind: "automation_consent",
    automationId: "aut_weekly",
    name: "Weekly customer report",
    description: "Builds the Monday customer-health report.",
    triggerSummary: "Every Monday at 8:00, America/Chicago",
    actionType: "job",
    runAs: { type: "person", id: "usr_sam" },
    runAsName: "Sam Rivera",
  },
};

function host(overrides: Partial<RequestHost> = {}): RequestHost {
  return {
    personId: "usr_sam",
    mayInstall: true,
    approveApp: vi.fn(async () => ({})),
    dismissApp: vi.fn(async () => ({})),
    consent: vi.fn(async () => ({})),
    appHref: "/spaces/spc_1/apps",
    automationHref: (id) => `/spaces/spc_1/automations/${id}`,
    mayCleanup: true,
    cleanup: vi.fn(async () => ({})),
    directorConfirm: vi.fn(async () => ({})),
    ...overrides,
  };
}

const show = (item: Request, h: RequestHost) =>
  render(
    <MemoryRouter>
      <RequestCard item={item} host={h} />
    </MemoryRouter>,
  );

describe("an app install request in the chat", () => {
  it("shows the app, what it asks for in plain words and what an update adds", () => {
    show(app, host());
    expect(screen.getByRole("heading", { name: /Update Reading tracker\?/ })).toBeInTheDocument();
    expect(screen.getByText("Keep its own data")).toBeInTheDocument();
    expect(screen.getByText("Fetch pages from https://api.example.org")).toBeInTheDocument();
    expect(screen.getAllByText("New")).toHaveLength(1);
  });

  it("approves with the hash it showed, through the same install call as the page", async () => {
    const h = host();
    show(app, h);
    await userEvent.click(screen.getByRole("button", { name: "Approve and install" }));
    expect(h.approveApp).toHaveBeenCalledWith({ appId: "app_reading", manifestHash: "hash-1" });
    expect(h.dismissApp).not.toHaveBeenCalled();
  });

  it("puts it off with Not now", async () => {
    const h = host();
    show(app, h);
    await userEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(h.dismissApp).toHaveBeenCalledWith({ requestId: "apr_1" });
    expect(h.approveApp).not.toHaveBeenCalled();
  });

  it("says why it did not go through, and keeps the buttons", async () => {
    show(
      app,
      host({
        approveApp: vi.fn(async () => Promise.reject(new Error("The app changed since it was asked for."))),
      }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Approve and install" }));
    expect(await screen.findByText(/The app changed since it was asked for/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve and install" })).toBeEnabled();
  });

  it("is read-only for someone who can't install apps, with a link to the page", () => {
    show(app, host({ mayInstall: false }));
    expect(screen.queryByRole("button", { name: "Approve and install" })).not.toBeInTheDocument();
    expect(
      screen.getByText(/Someone who can install apps in this space needs to approve it/),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Apps" })).toHaveAttribute("href", "/spaces/spc_1/apps");
  });

  it("settles into one quiet line saying what happened and who decided", () => {
    const by = { type: "person", id: "usr_sam" } as const;
    const { unmount } = show({ ...app, resolved: { outcome: "approved", by } }, host());
    expect(screen.getByText(/"Reading tracker" updated by you/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    unmount();
    const other = show(
      { ...app, resolved: { outcome: "dismissed", by: { type: "person", id: "usr_priya" } } },
      host(),
    );
    expect(screen.getByText(/"Reading tracker" not installed by a teammate/)).toBeInTheDocument();
    other.unmount();
    show({ ...app, resolved: { outcome: "superseded", by: "system" } }, host());
    expect(screen.getByText(/changed before it was decided/)).toBeInTheDocument();
  });
});

describe("an automation consent request in the chat", () => {
  it("shows what it does, when it runs and who it runs as, and allows it", async () => {
    const h = host();
    show(automation, h);
    expect(
      screen.getByRole("heading", { name: /Allow "Weekly customer report" to run as you\?/ }),
    ).toBeInTheDocument();
    expect(screen.getByText("Builds the Monday customer-health report.")).toBeInTheDocument();
    expect(screen.getByText("Every Monday at 8:00, America/Chicago")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(h.consent).toHaveBeenCalledWith({ automationId: "aut_weekly", grant: true });
  });

  it("declines", async () => {
    const h = host();
    show(automation, h);
    await userEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect(h.consent).toHaveBeenCalledWith({ automationId: "aut_weekly", grant: false });
  });

  it("is read-only for everyone but the member it runs as, saying who must decide", () => {
    show(automation, host({ personId: "usr_priya" }));
    expect(screen.queryByRole("button", { name: "Allow" })).not.toBeInTheDocument();
    expect(screen.getByText(/needs Sam Rivera to allow it/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open the automation" })).toHaveAttribute(
      "href",
      "/spaces/spc_1/automations/aut_weekly",
    );
  });

  it("settles into one quiet line", () => {
    show({ ...automation, resolved: { outcome: "declined", by: { type: "person", id: "usr_sam" } } }, host());
    expect(screen.getByText(/not allowed to run as Sam Rivera by you/)).toBeInTheDocument();
  });
});

describe("what a job left open, in the chat (ticket #228)", () => {
  const left: Request = {
    type: "request",
    key: "r:req_clean",
    requestId: "req_clean",
    request: {
      kind: "job_cleanup",
      jobId: "job_report",
      items: [
        { id: "terminal:term_dev", kind: "terminal", title: "npm run dev", why: "port" },
        { id: "tab:t1", kind: "tab", title: "Garden Shop", why: "open" },
      ],
    },
  };

  it("tells someone who can't decide that the owner can", () => {
    show(left, host({ mayCleanup: false }));
    expect(
      screen.getByText(/This job left 1 terminal and 1 browser tab open\. Its owner can close them/),
    ).toBeInTheDocument();
  });

  it("settles into one line saying what was decided, and into nothing once withdrawn", () => {
    const { unmount } = show(
      { ...left, resolved: { outcome: "approved", by: { type: "person", id: "usr_sam" } } },
      host(),
    );
    expect(screen.getByText(/Closed what this job left open/)).toBeInTheDocument();
    unmount();
    const kept = show(
      { ...left, resolved: { outcome: "dismissed", by: { type: "person", id: "usr_sam" } } },
      host(),
    );
    expect(screen.getByText(/Kept 1 terminal and 1 browser tab open/)).toBeInTheDocument();
    kept.unmount();
    const gone = show({ ...left, resolved: { outcome: "superseded", by: "system" } }, host());
    expect(gone.container.textContent).toBe("");
  });
});

describe("a Director confirm request in the chat", () => {
  const confirm: Request = {
    type: "request",
    key: "r:apr_9",
    requestId: "apr_9",
    request: {
      kind: "director_confirm",
      tool: "people.invite",
      summary: "Invite lee@example.test as a member",
      input: { email: "lee@example.test" },
      inputHash: "h1",
    },
  };

  it("shows the summary and tool, and Allow calls director.confirm", async () => {
    const h = host();
    show(confirm, h);
    expect(screen.getByText("Invite lee@example.test as a member")).toBeInTheDocument();
    expect(screen.getByText("people.invite")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(h.directorConfirm).toHaveBeenCalledWith({ requestId: "apr_9", allow: true });
  });

  it("Deny sends the note", async () => {
    const h = host();
    show(confirm, h);
    await userEvent.type(screen.getByLabelText("Note for Director"), "Ask Lee first");
    await userEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(h.directorConfirm).toHaveBeenCalledWith({
      requestId: "apr_9",
      allow: false,
      note: "Ask Lee first",
    });
  });

  it("asks for one job's permission mode in words, with the job, the change and Director's reason", async () => {
    const h = host();
    const mode: Request = {
      ...confirm,
      request: {
        kind: "director_confirm",
        tool: "jobs.setPermissionMode",
        spaceId: "spc_garden",
        summary: 'Use Always allow for "Check every link"',
        input: {},
        inputHash: "h2",
        permission: {
          jobId: "job_links",
          title: "Check every link",
          harnessLabel: "Codex",
          fromLabel: "Ask first",
          toLabel: "Always allow",
          description: "Runs everything without asking.",
          unrestricted: true,
          reason: "It runs the same check on 40 pages.",
        },
      },
    };
    const { unmount } = show(mode, h);
    expect(screen.getByRole("heading", { name: "Let this job act without asking?" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Check every link" })).toHaveAttribute(
      "href",
      "/spaces/spc_garden/jobs/job_links",
    );
    for (const text of ["Codex", "Ask first", "Always allow", "It runs the same check on 40 pages."])
      expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.getByText(/will run commands and edit files without asking.*only this job/)).toBeVisible();
    expect(screen.queryByText("jobs.setPermissionMode")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Allow for this job" }));
    expect(h.directorConfirm).toHaveBeenCalledWith({ requestId: "apr_9", allow: true });
    unmount();
    show({ ...mode, resolved: { outcome: "declined", by: { type: "person", id: "usr_sam" } } }, h);
    expect(screen.getByText(/Denied: Use Always allow for "Check every link"/)).toBeInTheDocument();
  });

  it("is a quiet line once decided", () => {
    show({ ...confirm, resolved: { outcome: "approved", by: { type: "person", id: "usr_sam" } } }, host());
    expect(screen.getByText(/Allowed: Invite lee@example.test as a member/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow" })).not.toBeInTheDocument();
  });
});

it("shows worker scope, keeps a blocker actionable and hides decisions from other people", async () => {
  const need: Request = {
    type: "request",
    key: "r:apr_need",
    requestId: "apr_need",
    request: {
      kind: "worker_need",
      need: { kind: "package", name: "tree", reason: "List the project folder" },
      key: "package/tree",
      directorJobId: "job_d",
      ownerId: "usr_sam",
    },
  };
  const decideHelp = vi.fn(async () => ({ status: "blocked", next: "Start the space first." }));
  const view = show(need, host({ decideHelp }));
  await userEvent.click(screen.getByRole("button", { name: "Prepare tree" }));
  expect(decideHelp).toHaveBeenCalledWith("apr_need", "prepare");
  expect(await screen.findByText("Start the space first.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled();
  view.unmount();
  show(need, host({ decideHelp, personId: "usr_lee" }));
  expect(screen.queryByRole("button", { name: "Prepare tree" })).not.toBeInTheDocument();
});
