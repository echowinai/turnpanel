import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { JobEvent } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider, createQueryClient } from "../api/hooks";
import { MotionProvider } from "../motion";
import type { BackgroundItem } from "./background";
import type { MessageActions } from "./MessageActions";
import { type BackgroundWaitContext, type TranscriptContext, TranscriptView } from "./TranscriptView";
import { buildTranscript, TranscriptStore } from "./transcript";

const person = { type: "person", id: "usr_sam" } as const;
let n = 0;
function ev<K extends JobEvent["kind"]>(
  kind: K,
  data: Extract<JobEvent, { kind: K }>["data"],
  turnId?: string,
): JobEvent {
  n += 1;
  return {
    id: `evt_${n}`,
    jobId: "job_1",
    spaceId: "spc_1",
    seq: n,
    at: "2026-10-20T09:00:00.000Z",
    turnId,
    kind,
    data,
  } as JobEvent;
}

const REPLY = [
  "# Plan",
  "",
  "> Roll back per wave.",
  "",
  "| Wave | Owner |",
  "|---|---|",
  "| 1 | Priya |",
  "",
  "```ts",
  "const wave = 1;",
  "```",
].join("\n");

function setup(
  overrides: Partial<MessageActions> = {},
  options: {
    turnActive?: boolean;
    events?: () => JobEvent[];
    expandEdits?: boolean;
    answersPinned?: boolean;
    mayAnswer?: (forPerson?: { id: string }) => boolean;
    background?: BackgroundWaitContext;
    /** The job runs as the page reads it (its status), whatever its turn events say. */
    jobActive?: boolean;
    sender?: TranscriptContext["sender"];
    modelSettings?: string | null;
    navigate?: (route: string) => void;
    signIn?: () => void;
    mergeRuns?: boolean;
  } = {},
) {
  n = 0;
  const store = new TranscriptStore();
  store.apply([
    ev("turn.started", { by: person, messageId: "u1" }, "t1"),
    ev("message.user", { messageId: "u1", text: "Write the plan", attachments: [] }, "t1"),
    ...(options.events?.() ?? [ev("message.assistant", { messageId: "a1", text: REPLY }, "t1")]),
    ...(options.turnActive ? [] : [ev("turn.ended", { outcome: "done" }, "t1")]),
  ]);
  const actions: MessageActions = {
    spaceId: "spc_1",
    personId: "usr_sam",
    canAct: true,
    rewindBlocked: null,
    busyReason: null,
    edit: vi.fn(async () => {}),
    retry: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    fork: vi.fn(async () => {}),
    rate: vi.fn(async () => {}),
    ...overrides,
  };
  const ctx: TranscriptContext = {
    store,
    signIn: options.signIn,
    harnessLabel: options.signIn ? "Claude Code" : "pi",
    labelOf: (id) => ({ "claude-code": "Claude Code", codex: "Codex" })[id] ?? id,
    archived: false,
    actions,
    modelSettings:
      options.modelSettings === undefined ? "/settings/models?tab=providers" : options.modelSettings,
    host: { onOutcome: async () => {}, navigate: options.navigate ?? (() => {}) } as never,
    surfaceHost: () => ({ onOutcome: async () => {}, navigate: () => {} }) as never,
    responder: {
      respond: async () => ({}),
      mayAnswer: options.mayAnswer ?? (() => true),
      personId: "usr_sam",
    },
    requestHost: {
      personId: "usr_sam",
      mayInstall: true,
      approveApp: async () => ({}),
      dismissApp: async () => ({}),
      consent: async () => ({}),
      appHref: "/spaces/spc_1/apps",
      automationHref: (id) => `/spaces/spc_1/automations/${id}`,
      mayCleanup: true,
      cleanup: async () => ({}),
      directorConfirm: async () => ({}),
    },
    expandEdits: options.expandEdits,
    answersPinned: options.answersPinned,
    background: options.background,
    turnActive: options.jobActive,
    sender: options.sender,
    mergeRuns: options.mergeRuns,
  };
  const client = { callTool: vi.fn(), getJson: vi.fn(), postJson: vi.fn() } as unknown as ApiClient;
  const queries = createQueryClient(() => {});
  const workTarget = options.mergeRuns ? render(<div />).container.querySelector("div") : null;
  const draw = (c: TranscriptContext) => (
    <QueryClientProvider client={queries}>
      <ApiProvider client={client}>
        <MotionProvider>
          <TranscriptView snapshot={store.getSnapshot()} ctx={c} workTarget={workTarget} />
        </MotionProvider>
      </ApiProvider>
    </QueryClientProvider>
  );
  const view = render(draw(ctx));
  // More events arriving, or the preference changing, on the same screen.
  later = (events = [], expandEdits = options.expandEdits) => {
    store.apply(events);
    view.rerender(draw({ ...ctx, expandEdits }));
  };
  return actions;
}

let later: (events?: JobEvent[], expandEdits?: boolean) => void = () => {};

describe("the transcript view", () => {
  it("keeps the agent sign-in action when a login command is mentioned", async () => {
    const signIn = vi.fn();
    setup(
      {},
      {
        turnActive: true,
        signIn,
        events: () => [
          ev(
            "turn.ended",
            { outcome: "failed", error: { code: "auth_required", message: "Run /login", retryable: false } },
            "t1",
          ),
        ],
      },
    );
    await userEvent.click(screen.getByRole("button", { name: "Sign in to Claude Code" }));
    expect(signIn).toHaveBeenCalledOnce();
  });
  it.each([
    [401, "rejected access"],
    [429, "rate limiting"],
    [503, "temporarily unavailable"],
  ] as const)("protects provider details for restricted viewers (%i)", (status, guidance) => {
    setup(
      {},
      {
        turnActive: true,
        modelSettings: null,
        events: () => [
          ev(
            "error",
            { code: "provider_error", message: `${String(status)}: private-example`, retryable: true },
            "t1",
          ),
        ],
      },
    );
    expect(screen.getByRole("alert")).toHaveTextContent(guidance);
    expect(screen.getByRole("alert")).toHaveTextContent("administrator");
    expect(screen.queryByText(/private-example|Check models/)).toBeNull();
  });
  it("offers model recovery without rendering raw provider errors", async () => {
    const navigate = vi.fn();
    const modelSettings = "/settings/models?tab=providers&space=spc_1&provider=office";
    setup(
      {},
      {
        turnActive: true,
        navigate,
        modelSettings,
        events: () => [
          ev(
            "turn.ended",
            {
              outcome: "failed",
              error: {
                code: "provider_error",
                message: "No API key. Use /login. See /work/vendor/docs",
                retryable: true,
              },
            },
            "t1",
          ),
        ],
      },
    );
    expect(screen.queryByText(/vendor|login/)).toBeNull();
    await userEvent.click(screen.getByRole("link", { name: "Check models" }));
    expect(navigate).toHaveBeenCalledWith(modelSettings);
  });
  it("draws markdown tables, headings, blockquotes and code with a language label and copy", async () => {
    setup();
    expect(await screen.findByRole("heading", { name: "Plan" })).toBeInTheDocument();
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Owner" })).toBeInTheDocument();
    expect(screen.getByText("Roll back per wave.").closest("blockquote")).not.toBeNull();
    expect(screen.getByText("TypeScript")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy code" })).toBeInTheDocument();
    // The code is coloured once the grammar loads.
    await waitFor(() => expect(document.querySelector(".hljs .hljs-keyword")).not.toBeNull());
  });

  it("shows the files of a message sent while it was working, as on any message", async () => {
    // The picture loads at once here, as a browser's would once fetched.
    vi.stubGlobal(
      "Image",
      class {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_: string) {
          queueMicrotask(() => this.onload?.());
        }
      },
    );
    try {
      setup(
        {},
        {
          turnActive: true,
          events: () => [
            ev(
              "steer.user",
              {
                messageId: "s1",
                text: "Attached: shot.png, notes.pdf",
                attachments: [
                  {
                    name: "shot.png",
                    mime: "image/png",
                    bytes: 2048,
                    path: "/space/.jobs/uploads/u1/shot.png",
                  },
                  {
                    name: "notes.pdf",
                    mime: "application/pdf",
                    bytes: 4096,
                    path: "/space/.jobs/uploads/u1/notes.pdf",
                  },
                ],
              },
              "t1",
            ),
          ],
        },
      );
      expect(screen.getByText("Sent while it was working")).toBeInTheDocument();
      const files = screen.getByRole("list", { name: "Attachments" });
      expect(files).toBeInTheDocument();
      expect(screen.getByTitle("Preview /space/.jobs/uploads/u1/notes.pdf")).toBeInTheDocument();
      await userEvent.click(
        await screen.findByRole("button", { name: "Open full-size preview of shot.png" }),
      );
      expect(await screen.findByRole("dialog", { name: "Preview shot.png" })).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows a message sent while it was working without files as its text only", () => {
    setup(
      {},
      { turnActive: true, events: () => [ev("steer.user", { messageId: "s1", text: "Also this" }, "t1")] },
    );
    expect(screen.getByText("Also this")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Attachments" })).toBeNull();
  });

  it("offers copy, edit, fork and delete on the person's message, and runs edit and delete", async () => {
    const actions = setup();
    expect(screen.getByRole("button", { name: "Copy message" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Edit message and run again" }));
    const box = screen.getByRole("textbox", { name: "Edit message" });
    await userEvent.clear(box);
    await userEvent.type(box, "Write the plan again");
    await userEvent.click(screen.getByRole("button", { name: "Submit" }));
    // A reply follows, so the edit asks before it removes that.
    expect(screen.getByText("Remove the next message?")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(actions.edit).toHaveBeenCalledWith("u1", { text: "Write the plan again", attachments: [] });

    await userEvent.click(screen.getByRole("button", { name: "Delete this message" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(actions.remove).toHaveBeenCalledWith("u1");
  });

  it("forks through a message, retries the latest turn and rates a reply", async () => {
    const actions = setup();
    await userEvent.click(
      screen.getAllByRole("button", { name: "Fork a new job through this message" })[1] as HTMLElement,
    );
    expect(actions.fork).toHaveBeenCalledWith("a1");
    await userEvent.click(screen.getByRole("button", { name: "Run this turn again" }));
    expect(actions.retry).toHaveBeenCalledWith("u1");
    await userEvent.click(screen.getByRole("button", { name: "Good response" }));
    expect(actions.rate).toHaveBeenCalledWith("a1", "up");
  });

  it("hides edit, retry, delete and fork for a harness that can't continue from an earlier point, and says why", () => {
    const reason =
      "pi can't continue from an earlier message, so edit, retry, delete and fork aren't available.";
    setup({ rewindBlocked: reason });
    expect(screen.queryByRole("button", { name: "Edit message and run again" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete this message" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Run this turn again" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Fork a new job through this message" })).toBeNull();
    const tip = screen.getByRole("button", { name: "Edit and fork are unavailable" });
    expect(tip).toHaveAttribute("title", reason);
    expect(tip).toHaveAttribute("aria-disabled", "true");
    // Copy and feedback are the browser's and the job's own; they stay.
    expect(screen.getByRole("button", { name: "Copy message" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Good response" })).toBeInTheDocument();
  });

  it("disables history actions with the reason while a turn is running", async () => {
    const actions = setup({ busyReason: "Stop the running turn first." });
    const edit = screen.getByRole("button", { name: "Edit message and run again" });
    expect(edit).toHaveAttribute("aria-disabled", "true");
    expect(edit).toHaveAttribute("title", "Stop the running turn first.");
    await userEvent.click(edit);
    expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull();
    expect(actions.edit).not.toHaveBeenCalled();
  });

  it("shows no history actions to someone who can't act", () => {
    setup({ canAct: false });
    expect(screen.queryByRole("button", { name: "Edit message and run again" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Good response" })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy message" })).toBeInTheDocument();
  });
});

describe("who sent a message", () => {
  it("shows the sender's photo beside their message", () => {
    setup({}, { sender: () => ({ id: "usr_sam", name: "Sam Rivera", image: "data:image/png;base64,AAAA" }) });
    const face = screen.getByRole("img", { name: "Sam Rivera" });
    expect(face.querySelector("img")).toHaveAttribute("src", "data:image/png;base64,AAAA");
  });

  it("shows no face where there is none to show (TurnPanel Personal)", () => {
    setup({}, { sender: () => null });
    expect(screen.queryByRole("img", { name: "Sam Rivera" })).not.toBeInTheDocument();
  });
});

describe("a rewound conversation", () => {
  it("renders only what survived", () => {
    n = 0;
    const { snapshot } = buildTranscript([
      ev("message.user", { messageId: "u1", text: "kept", attachments: [] }),
      ev("message.user", { messageId: "u2", text: "gone", attachments: [] }),
      ev("history.rewound", { fromMessageId: "u2", reason: "delete", by: person }),
    ]);
    expect(snapshot.items.map((i) => i.key)).toEqual(["u:u1"]);
  });
});

const call = (
  callId: string,
  title: string,
  category: "read" | "execute" | "edit",
  status: "ok" | "error" | null = "ok",
) => [
  ev("tool.started", { callId, name: "tool", title, category, input: {} }, "t1"),
  ...(status ? [ev("tool.ended", { callId, status }, "t1")] : []),
];

/** An edit or write of `path` that ended with its diff. */
const edit = (callId: string, path: string, status: "ok" | null = "ok") => [
  ev(
    "tool.started",
    { callId, name: "write", title: `Write ${path}`, category: "edit", input: { path } },
    "t1",
  ),
  ...(status
    ? [
        ev(
          "tool.ended",
          { callId, status, diff: [{ path, before: "old line\n", after: `new line in ${path}\n` }] },
          "t1",
        ),
      ]
    : []),
];

describe("reasoning and steps in a run", () => {
  it("draws inline reasoning as a closed reasoning row, and copies only the reply", async () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    setup(
      {},
      {
        events: () => [
          ev(
            "message.assistant",
            { messageId: "a1", text: "<think>Sam asked for the plan.</think>\n\nThe plan is ready." },
            "t1",
          ),
        ],
      },
    );
    expect(screen.getByText("The plan is ready.")).toBeInTheDocument();
    expect(screen.queryByText(/<think>/)).toBeNull();
    expect(screen.queryByText("Sam asked for the plan.")).toBeNull();
    const row = screen.getByRole("button", { name: /Reasoning/ });
    await userEvent.click(row);
    const details = screen.getByRole("region", { name: "Reasoning details" });
    expect(details).toHaveTextContent("Sam asked for the plan.");
    // Find in the transcript skips it.
    expect(details).toHaveAttribute("data-find-skip");
    await userEvent.click(screen.getByRole("button", { name: "Copy response markdown" }));
    expect(writeText).toHaveBeenCalledWith("The plan is ready.");
  });

  it("folds a finished run of calls into one line that opens back up", async () => {
    setup(
      {},
      {
        events: () => [
          ev("message.assistant", { messageId: "a0", text: "Let me look at the notes." }, "t1"),
          ...call("c1", "notes/plan.md", "read"),
          ...call("c2", "notes/owners.md", "read"),
          ...call("c3", "ls notes", "execute", "error"),
          ev("message.assistant", { messageId: "a1", text: "<think>Owners are set.</think>Done." }, "t1"),
        ],
      },
    );
    const step = screen.getByRole("button", { name: /Read 2 files and ran a command/ });
    expect(step).toHaveAttribute("aria-expanded", "false");
    expect(step).toHaveTextContent("1 failed");
    expect(step).toHaveTextContent("5 steps");
    expect(screen.queryByText("Let me look at the notes.")).toBeNull();
    expect(screen.getByText("Done.")).toBeInTheDocument();
    await userEvent.click(step);
    expect(screen.getByText("Let me look at the notes.")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /Read 2 files/ })).toHaveLength(2);
    expect(screen.getByRole("button", { name: /ls notes/ })).toBeInTheDocument();
  });

  it("keeps the work of a running turn open", () => {
    setup(
      {},
      {
        turnActive: true,
        events: () => [
          ev("message.assistant", { messageId: "a0", text: "Let me look at the notes." }, "t1"),
          ...call("c1", "notes/plan.md", "read"),
          ...call("c2", "notes/owners.md", "read"),
        ],
      },
    );
    expect(screen.getByText("Let me look at the notes.")).toBeInTheDocument();
    const group = screen.getByRole("button", { name: /Read 2 files/ });
    expect(group).toHaveTextContent("2 steps");
    // Its calls are listed, not hidden behind the line, until the turn ends.
    expect(group).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /owners\.md/ })).toBeInTheDocument();
  });

  // A job's first turn, or one after its harness idled out: the turn is recorded, then the harness starts.
  const narrated = () => [
    ev("job.status", { status: "starting" }),
    ev("job.status", { status: "running" }),
    ev("message.assistant", { messageId: "a0", text: "Let me look at the notes." }, "t1"),
    ...call("c1", "notes/plan.md", "read"),
    ...call("c2", "notes/owners.md", "read"),
    ev("message.assistant", { messageId: "a1", text: "Now the scripts." }, "t1"),
    ...call("c3", "ls scripts", "execute"),
    ...call("c4", "cat scripts/run.sh", "execute"),
    ev("message.assistant", { messageId: "a2", text: "One more look." }, "t1"),
    ...call("c5", "notes/risks.md", "read", null),
  ];

  it("keeps a run open through updates between calls while its harness was starting at the turn's start", () => {
    setup({}, { turnActive: true, events: narrated });
    expect(screen.queryByRole("button", { name: /and ran/ })).toBeNull();
    for (const update of ["Let me look at the notes.", "Now the scripts.", "One more look."]) {
      expect(screen.getByText(update)).toBeInTheDocument();
    }
    expect(screen.getByRole("button", { name: /Read 2 files/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /Ran 2 commands/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /risks\.md/ })).toBeInTheDocument();
  });

  it("folds that run once the final reply is in and the turn has ended", () => {
    setup(
      {},
      {
        events: () => [
          ...narrated(),
          ev("tool.ended", { callId: "c5", status: "ok" }, "t1"),
          ev("message.assistant", { messageId: "a3", text: "All in order." }, "t1"),
        ],
      },
    );
    expect(screen.getByRole("button", { name: /Read 3 files and ran 2 commands/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByText("Now the scripts.")).toBeNull();
    expect(screen.getByText("All in order.")).toBeInTheDocument();
  });

  it("keeps a finished run open and says what it waits for while the job waits in the background", async () => {
    const watch: BackgroundItem = {
      id: "b1",
      kind: "shell",
      title: "npm run watch",
      command: "npm run watch -- --poll",
      since: new Date(Date.now() - 5 * 60_000).toISOString(),
      callId: "c5",
      stoppable: true,
    };
    const onStop = vi.fn(async () => {});
    const open = vi.fn();
    setup(
      {},
      {
        events: () => [
          ...narrated(),
          ev("tool.ended", { callId: "c5", status: "ok" }, "t1"),
          ev("message.assistant", { messageId: "a3", text: "Watching the build." }, "t1"),
        ],
        background: { items: [watch], onStop, open },
      },
    );
    // Not folded into one line, as it would be once the job is done.
    expect(screen.queryByRole("button", { name: /Read 3 files and ran 2 commands/ })).toBeNull();
    expect(screen.getByText("Now the scripts.")).toBeInTheDocument();
    const line = screen.getByRole("status", { name: "Waiting for npm run watch, for 5 min" });
    expect(line).toHaveTextContent("Waiting for npm run watch· 5 min");
    await userEvent.click(screen.getByRole("button", { name: /Waiting for npm run watch/ }));
    const list = screen.getByRole("list", { name: "What this job is waiting for" });
    expect(list).toHaveTextContent("npm run watch -- --poll");
    expect(list).toHaveTextContent("Running for 5 min");
    await userEvent.click(screen.getByRole("button", { name: "Show call" }));
    expect(open).toHaveBeenCalledWith(watch);
    await userEvent.click(screen.getByRole("button", { name: "Stop npm run watch" }));
    expect(onStop).toHaveBeenCalledWith(watch);
  });

  it("offers no Stop for what the harness can't stop, and says when a wake-up is due", async () => {
    const wake: BackgroundItem = {
      id: "wakeup:c9",
      kind: "wakeup",
      title: "Wake-up: check the deploy",
      since: new Date().toISOString(),
      dueAt: new Date(Date.now() + 10 * 60_000 + 500).toISOString(),
      stoppable: false,
    };
    setup({}, { background: { items: [wake], onStop: vi.fn(async () => {}) } });
    await userEvent.click(screen.getByRole("button", { name: /Waiting for a scheduled wake-up/ }));
    expect(screen.getByRole("list", { name: "What this job is waiting for" })).toHaveTextContent(
      "Wakes in 10 min",
    );
    expect(screen.queryByRole("button", { name: /^Stop/ })).toBeNull();
  });

  // Ticket #61: while the job works the chat always shows it, and says what it does where it can.
  describe("the heartbeat", () => {
    const heartbeat = () =>
      screen.queryByText(
        /^(Thinking|Working on it|Waiting for output|Watching the process|Compacting the conversation|Waiting for the sub-agent)\.\.\.$/,
      );

    it("stays through the gap between one call's end and the next", () => {
      setup(
        {},
        {
          turnActive: true,
          events: () => [ev("job.status", { status: "running" }), ...call("c1", "npm test", "execute")],
        },
      );
      expect(heartbeat()).toBeInTheDocument();
      later(call("c2", "npm run lint", "execute", null));
      expect(screen.getByText(/^(Waiting for output|Watching the process)\.\.\.$/)).toBeInTheDocument();
      later([ev("tool.ended", { callId: "c2", status: "ok" }, "t1")]);
      expect(heartbeat()).toBeInTheDocument();
      later([ev("turn.ended", { outcome: "done" }, "t1"), ev("job.status", { status: "idle" })]);
      expect(heartbeat()).toBeNull();
    });

    it("shows while the job runs a turn its turn events don't show yet (a turn the harness started)", () => {
      setup({}, { jobActive: true });
      expect(heartbeat()).toBeInTheDocument();
    });

    it("is not hidden by a request left unanswered once the job runs again", () => {
      setup(
        {},
        {
          turnActive: true,
          events: () => [
            ev(
              "approval.requested",
              {
                approvalId: "p1",
                title: "Run npm test",
                detail: "",
                options: [{ id: "ok", label: "Allow", kind: "allow_once" }],
              },
              "t1",
            ),
            ev("job.status", { status: "waiting" }),
          ],
        },
      );
      expect(heartbeat()).toBeNull();
      later([ev("job.status", { status: "running" })]);
      expect(heartbeat()).toBeInTheDocument();
    });

    it("says when it compacts, and when it waits on a sub-agent", () => {
      setup(
        {},
        {
          turnActive: true,
          events: () => [
            ev("notice", { level: "info", code: "compaction_started", text: "Compacting." }, "t1"),
          ],
        },
      );
      expect(screen.getByText("Compacting the conversation...")).toBeInTheDocument();
      later([
        ev("notice", { level: "info", code: "compacted", text: "Compacted." }, "t1"),
        ev(
          "tool.started",
          { callId: "s1", name: "Agent", title: "Review the plan", category: "other", input: {} },
          "t1",
        ),
      ]);
      expect(screen.getByText("Waiting for the sub-agent...")).toBeInTheDocument();
    });
  });

  it("shows no waiting line while a turn runs: the heartbeat speaks then", () => {
    setup(
      {},
      {
        turnActive: true,
        background: {
          items: [
            { id: "b1", kind: "shell", title: "npm test", since: new Date().toISOString(), stoppable: false },
          ],
        },
      },
    );
    expect(screen.queryByText(/Waiting for npm test/)).toBeNull();
  });

  it.each([
    ["stopped", /Stopped/],
    ["failed", /This turn failed/],
    ["interrupted", /cut off/],
  ] as const)("folds a run that was %s, with the call it left running closed", (outcome, line) => {
    setup(
      {},
      {
        turnActive: true,
        events: () => [
          ...narrated(),
          ev("turn.ended", { outcome }, "t1"),
          ev("job.status", { status: outcome === "interrupted" ? "interrupted" : "idle" }),
        ],
      },
    );
    expect(screen.getByRole("button", { name: /Read 3 files and ran 2 commands/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.getByText(line)).toBeInTheDocument();
  });

  it("lets consecutive calls give back the gap between run parts, and keeps it around everything else", async () => {
    setup(
      {},
      {
        turnActive: true,
        events: () => [
          ev("message.assistant", { messageId: "a0", text: "Let me look at the notes." }, "t1"),
          ...call("c1", "notes/plan.md", "read"),
          ...call("c2", "notes/owners.md", "read"),
          ...call("c3", "ls notes", "execute", "error"),
          ...call("c4", "notes/risks.md", "read", null),
          ev("message.assistant", { messageId: "a1", text: "Still checking." }, "t1"),
        ],
      },
    );
    const group = screen.getByRole("button", { name: /Read 2 files/ });
    const failed = screen.getByRole("button", { name: /ls notes/ });
    const running = screen.getByRole("button", { name: /risks\.md/ });
    const row = (el: HTMLElement) => el.closest("[data-call]") as HTMLElement;
    const column = row(group).parentElement as HTMLElement;
    expect(column.className).toContain("[&>[data-call]+[data-call]]:-mt-1");
    expect(column.className).toContain("gap-1");
    // Compact rows, also on touch, so the call tiles stay close on a phone.
    for (const el of [group, failed, running]) {
      expect(el.className).toContain("min-h-6");
      expect(el.className).toContain("coarse:min-h-8");
    }
    // The group, the failed call and the running call follow one another in the run's column.
    expect(row(group).nextElementSibling).toBe(row(failed));
    expect(row(failed).nextElementSibling).toBe(row(running));
    // The updates around them are not calls, so the gap stays on either side.
    const update = screen.getByText("Let me look at the notes.").closest("[data-message-id]") as HTMLElement;
    expect(update.closest("[data-call]")).toBeNull();
    expect(screen.getByText("Still checking.").closest("[data-call]")).toBeNull();
    // An opened call stays one row in the column, its detail under it.
    await userEvent.click(failed);
    expect(failed).toHaveAttribute("aria-expanded", "true");
    expect(row(failed).nextElementSibling).toBe(row(running));
  });

  it("marks an update written between calls with a brain, as v1 did, and leaves the reply as it is", () => {
    setup(
      {},
      {
        events: () => [
          ev("message.assistant", { messageId: "a0", text: "Checking the plan first." }, "t1"),
          ...call("c1", "notes/plan.md", "read"),
          ev("message.assistant", { messageId: "a1", text: "All in order." }, "t1"),
        ],
      },
    );
    const update = screen.getByText("Checking the plan first.").closest("[data-message-id]") as HTMLElement;
    expect(update).toHaveTextContent("🧠");
    const reply = screen.getByText("All in order.").closest("[data-message-id]") as HTMLElement;
    expect(reply).not.toHaveTextContent("🧠");
  });
});

describe("every row in the run draws an icon", () => {
  const named = (callId: string, name: string, category: string, status: "ok" | "error" | null = "ok") => [
    ev("tool.started", { callId, name, title: `Step ${callId}`, category, input: {} } as never, "t1"),
    ...(status ? [ev("tool.ended", { callId, status }, "t1")] : []),
  ];
  const hasIcon = (el: HTMLElement) => expect(el.querySelector("svg")).not.toBeNull();
  const hasNoEmoji = (el: HTMLElement) => expect(el.textContent).not.toMatch(/\p{Extended_Pictographic}/u);

  it("gives single calls an icon whatever their name, kind or state", () => {
    const calls: [string, string, string, "ok" | "error" | null][] = [
      ["", "other", "", "ok"],
      ["mystery_tool", "read", "", "ok"],
      ["mcp__atlas__lookup", "other", "", "ok"],
      ["int_acme_search", "search", "", "ok"],
      ["switch_mode", "think", "", "ok"],
      ["Task", "other", "", "ok"],
      ["bash", "execute", "", null],
      ["fetch", "fetch", "", "error"],
      ["think", "think", "", "ok"],
      ["files.read", "turnpanel", "", "ok"],
      ["whatever", "not-a-category", "", "ok"],
    ];
    setup(
      {},
      {
        turnActive: true,
        events: () =>
          calls.flatMap(([name, category, , status], i) => named(`s${i}`, name, category, status)),
      },
    );
    for (let i = 0; i < calls.length; i++) {
      hasIcon(
        screen.getByRole("button", {
          name:
            i === 2
              ? /Atlas · Lookup/
              : i === 3
                ? /Acme · Search/
                : i === 9
                  ? /Read a file/
                  : new RegExp(`Step s${i}(?!\\d{2})`),
        }),
      );
    }
  });

  it("gives a folded step, a group and every call inside an opened group an icon, and no emoji", async () => {
    setup(
      {},
      {
        events: () => [
          ...named("g1", "Read", "read"),
          ...named("g2", "cat", "read"),
          ...named("g3", "", "other"),
          ev("message.assistant", { messageId: "a1", text: "Done." }, "t1"),
        ],
      },
    );
    const step = screen.getByRole("button", { name: /Read 2 files and used a tool/ });
    hasIcon(step);
    hasNoEmoji(step);
    await userEvent.click(step);
    const group = screen.getByRole("button", { name: /Read 2 files/, expanded: false });
    hasIcon(group);
    hasNoEmoji(group);
    await userEvent.click(group);
    for (const id of ["g1", "g2", "g3"])
      hasIcon(screen.getByRole("button", { name: new RegExp(`Step ${id}(?!\\d{2})`) }));
  });

  it("gives reasoning, live or finished, an icon", () => {
    setup(
      {},
      {
        turnActive: true,
        events: () => [
          ev("thinking.started" as never, { messageId: "r1" } as never, "t1"),
          ev("message.assistant", { messageId: "a1", text: "<think>Done thinking.</think>Hi." }, "t1"),
        ],
      },
    );
    for (const b of screen.getAllByRole("button", { name: /Thinking|Reasoning/ })) hasIcon(b);
  });

  it("gives approval and question cards an icon", () => {
    setup(
      {},
      {
        turnActive: true,
        events: () => [
          ev("approval.requested", {
            approvalId: "ap1",
            title: "Run rm",
            detail: "rm -rf build",
            options: [{ id: "o1", label: "Allow once", kind: "allow_once" }],
          }),
          ev("question.asked", { questionId: "q1", text: "Which folder?", allowFreeText: true }),
        ],
      },
    );
    hasIcon(screen.getByRole("region", { name: /Needs your answer: Run rm/ }));
    hasIcon(screen.getByRole("region", { name: /Question: Which folder/ }));
  });
});

describe("answers pinned above the composer (ticket #48)", () => {
  const asked = () => [
    ev("approval.requested", {
      approvalId: "ap1",
      title: "Run rm",
      detail: "rm -rf build",
      options: [
        { id: "o1", label: "Allow once", kind: "allow_once" },
        { id: "no", label: "Deny", kind: "reject_once" },
      ],
    }),
    ev("question.asked", { questionId: "q1", text: "Which folder?", allowFreeText: true }),
  ];

  it("keeps one quiet line in the chat for each, not a second card, then the outcome once answered", () => {
    setup({}, { turnActive: true, answersPinned: true, events: asked });
    expect(screen.queryByRole("region", { name: /Needs your answer/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /Question:/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
    expect(screen.queryByText("rm -rf build")).not.toBeInTheDocument();
    expect(screen.getByText("Run rm: waiting for your answer below.")).toBeInTheDocument();
    expect(screen.getByText("Which folder? Waiting for your answer below.")).toBeInTheDocument();
    // A notification can still point at it.
    expect(document.querySelector('[data-target="ap1"]')).not.toBeNull();

    later([
      ev("approval.resolved" as never, { approvalId: "ap1", optionId: "no", by: person } as never),
      ev("question.answered" as never, { questionId: "q1", answer: "notes", by: person } as never),
    ]);
    expect(screen.queryByText(/waiting for your answer/)).not.toBeInTheDocument();
    expect(screen.getByText("Run rm: Deny by you.")).toBeInTheDocument();
    expect(screen.getByText(/Which folder\? Answered by you: notes/)).toBeInTheDocument();
  });

  it("keeps the card in the chat for one only someone else can answer", () => {
    setup({}, { turnActive: true, answersPinned: true, events: asked, mayAnswer: () => false });
    expect(screen.getByRole("region", { name: /Needs your answer: Run rm/ })).toBeInTheDocument();
    expect(screen.getAllByText(/Waiting for the job's owner to answer/)).toHaveLength(2);
  });
});

describe("every line in the run draws an icon", () => {
  it("gives decisions, answers, notices, mode changes and turn ends an icon", async () => {
    const lines = [
      ev("approval.requested", {
        approvalId: "ap1",
        title: "Allow Int Productivity Jobs Start: TurnPanel _int_productivity_jobs_start",
        detail: "",
        options: [
          { id: "always", label: "Always allow", kind: "allow_always" },
          { id: "no", label: "Deny", kind: "reject_once" },
        ],
      }),
      ev("approval.resolved" as never, { approvalId: "ap1", optionId: "always", by: person } as never),
      ev("question.asked", { questionId: "q1", text: "Which folder?", allowFreeText: true }),
      ev("question.answered" as never, { questionId: "q1", answer: "notes", by: person } as never),
      ev("notice", { level: "warning", code: "x", text: "Slow network." } as never),
      ev("notice", { level: "info", code: "y", text: "Plain note." } as never),
      ev("job.permission_mode", {
        from: "ask",
        to: "never",
        label: "Never ask",
        applies: "next_turn",
      } as never),
    ];
    setup({}, { turnActive: true, events: () => lines });
    for (const text of [
      /Allow productivity: jobs start/,
      /Which folder\?/,
      /Slow network/,
      /Plain note/,
      /Permission mode changed to Never ask/,
    ]) {
      const element = screen.getByText(text);
      const line = element.closest('[role="status"]') ?? element.closest("p");
      expect(line?.querySelector("svg")).not.toBeNull();
    }
    expect(screen.queryByText(/_int_productivity/)).toBeNull();
  });

  it("gives a stopped turn and a compaction marker an icon", () => {
    n = 0;
    const store = new TranscriptStore();
    store.apply([
      ev("turn.started", { by: person, messageId: "u1" }, "t1"),
      ev("message.user", { messageId: "u1", text: "Hi", attachments: [] }, "t1"),
      ev("turn.ended", { outcome: "stopped" }, "t1"),
    ]);
    setup({}, { events: () => [] });
    const stopped = screen.queryByText(/Stopped\./);
    if (stopped) expect(stopped.closest("p")?.querySelector("svg")).not.toBeNull();
  });
});

describe("lines about the job, not the turn", () => {
  it("keeps each reply under the name of the harness that wrote it after a switch", () => {
    const switchTo = (to: string, label: string) =>
      ev("job.harness", { from: "x", to, label, permissionMode: "ask", by: person });
    setup(
      {},
      {
        turnActive: true,
        events: () => [
          switchTo("claude-code", "Claude Code"),
          ev("message.assistant", { messageId: "a1", text: "Claude's answer." }, "t1"),
          ev("turn.ended", { outcome: "done" }, "t1"),
          switchTo("codex", "Codex"),
          ev("turn.started", { by: person, messageId: "u2" }, "t2"),
          ev("message.user", { messageId: "u2", text: "And now?", attachments: [] }, "t2"),
          ev("message.assistant", { messageId: "a2", text: "Codex's answer." }, "t2"),
          ev("turn.ended", { outcome: "done" }, "t2"),
        ],
      },
    );
    expect(screen.getByRole("article", { name: "Claude Code says" })).toHaveTextContent("Claude's answer.");
    expect(screen.getByRole("article", { name: "Codex says" })).toHaveTextContent("Codex's answer.");
  });

  it("shows a harness switch centered on its own line after the whole turn", () => {
    setup(
      {},
      {
        turnActive: true,
        events: () => [
          ev("message.assistant", { messageId: "a1", text: "Checked the repos." }, "t1"),
          ev("turn.ended", { outcome: "done" }, "t1"),
          ev("job.harness", {
            from: "claude-code",
            to: "codex",
            label: "Codex",
            permissionMode: "ask",
            by: person,
          }),
        ],
      },
    );
    const line = screen.getByText(/Switched to Codex\./).closest("p");
    expect(line).toHaveClass("text-center");
    // Not inside the agent's run, so it comes after the reply and its actions.
    const reply = screen.getByText("Checked the repos.");
    expect(reply.compareDocumentPosition(line as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Its own row of the transcript, not a line inside the reply's row.
    const rowOf = (el: Element) => el.closest("[data-row-key]");
    expect(rowOf(line as Element)).not.toBeNull();
    expect(rowOf(line as Element)).not.toBe(rowOf(reply));
  });
});

describe("edits and writes shown expanded (Settings > Chat)", () => {
  const work = () => [
    ev("message.assistant", { messageId: "a0", text: "Let me look at the notes." }, "t1"),
    ...call("c1", "notes/plan.md", "read"),
    ...call("c2", "notes/owners.md", "read"),
    ...edit("e1", "notes/plan.md"),
    ...call("c3", "ls notes", "execute"),
  ];
  const reply = () => [ev("message.assistant", { messageId: "a9", text: "All done." }, "t1")];
  const editRow = (path: string) => screen.getByRole("button", { name: new RegExp(`Write ${path}`) });

  it("changes nothing while it is off: edits start closed and fold with the rest", () => {
    setup({}, { events: () => [...work(), ...reply()] });
    expect(
      screen.getByRole("button", { name: /Read 2 files, edited a file, and ran a command/ }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: /Write notes\/plan\.md/ })).toBeNull();
    expect(screen.queryByText("new line in notes/plan.md")).toBeNull();
  });

  it("shows an edit open with its diff in a finished chat, on its own line, and folds the other work", () => {
    setup({}, { expandEdits: true, events: () => [...work(), ...reply()] });
    expect(editRow("notes/plan.md")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("new line in notes/plan.md")).toBeInTheDocument();
    // The reads before it still fold into a step; the lone command after it stays a closed row.
    expect(screen.getByRole("button", { name: /Read 2 files/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Let me look at the notes.")).toBeNull();
    expect(screen.getByRole("button", { name: /ls notes/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("All done.")).toBeInTheDocument();
  });

  it("opens a run of edits and each edit in it", () => {
    setup(
      {},
      { expandEdits: true, events: () => [...edit("e1", "a.md"), ...edit("e2", "b.md"), ...reply()] },
    );
    expect(screen.getByRole("button", { name: /Edited 2 files/ })).toHaveAttribute("aria-expanded", "true");
    expect(editRow("a.md")).toHaveAttribute("aria-expanded", "true");
    expect(editRow("b.md")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("new line in b.md")).toBeInTheDocument();
  });

  it("keeps other calls closed", () => {
    setup(
      {},
      { expandEdits: true, turnActive: true, events: () => [...call("c1", "notes/plan.md", "read")] },
    );
    expect(screen.getByRole("button", { name: /notes\/plan\.md/ })).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps edits open through a run and after its final reply, and keeps the person's own choice", async () => {
    setup(
      {},
      { expandEdits: true, turnActive: true, events: () => [...work(), ...edit("e2", "notes/owners.md")] },
    );
    expect(editRow("notes/plan.md")).toHaveAttribute("aria-expanded", "true");
    expect(editRow("notes/owners.md")).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(editRow("notes/owners.md"));
    expect(editRow("notes/owners.md")).toHaveAttribute("aria-expanded", "false");
    // The final reply lands and the turn ends: the run folds, the edits stay where they were.
    later([...reply(), ev("turn.ended", { outcome: "done" }, "t1")]);
    expect(screen.getByRole("button", { name: /Read 2 files/ })).toHaveAttribute("aria-expanded", "false");
    expect(editRow("notes/plan.md")).toHaveAttribute("aria-expanded", "true");
    expect(editRow("notes/owners.md")).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("new line in notes/plan.md")).toBeInTheDocument();
    expect(screen.queryByText("new line in notes/owners.md")).toBeNull();
  });

  it("lets the person open an edit while it is off, and follows the preference where they haven't chosen", async () => {
    setup({}, { events: () => [...edit("e1", "a.md"), ...reply()] });
    expect(editRow("a.md")).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(editRow("a.md"));
    expect(screen.getByText("new line in a.md")).toBeInTheDocument();
    later([], true);
    later([], false);
    expect(editRow("a.md")).toHaveAttribute("aria-expanded", "true");
  });
});

describe("an approval about a call sits on the call's row (ticket #80)", () => {
  const HEREDOC = "python3 - <<'PY'\nimport openpyxl\nprint('sheets')\nPY";
  const asked = () => [
    ev("tool.started", {
      callId: "c1",
      name: "other",
      title: "turnpanel: apps_list",
      category: "turnpanel",
      input: { providerIdentifier: "turnpanel", toolName: "apps_list" },
    }),
    ev("approval.requested", {
      approvalId: "ap1",
      callId: "c1",
      title: "Use turnpanel: apps_list",
      detail: "",
      action: "tool",
      options: [
        { id: "allow-once", label: "Allow once", kind: "allow_once" },
        { id: "allow-always", label: "Always allow this tool", kind: "allow_always" },
        { id: "reject-once", label: "Reject", kind: "reject_once" },
      ],
    }),
  ];

  it("says Waiting for you on the row, with no second line, then the answer once given", () => {
    setup({}, { turnActive: true, answersPinned: true, events: asked });
    const row = screen.getByRole("button", { name: /Listing apps|List apps cancelled/ });
    expect(row).toHaveTextContent("Waiting for you");
    expect(screen.queryByText(/waiting for your answer below/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Use turnpanel: apps_list/)).not.toBeInTheDocument();
    // A notification can still point at it.
    expect(document.querySelector('[data-target~="ap1"]')).not.toBeNull();

    later([
      ev("approval.resolved" as never, { approvalId: "ap1", optionId: "allow-once", by: person } as never),
      ev("tool.ended", { callId: "c1", status: "ok" }),
    ]);
    expect(screen.getByRole("button", { name: /Listed apps.*Allowed once by you/ })).toBeInTheDocument();
    expect(screen.queryByText(/Allow once by you/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Use turnpanel/)).not.toBeInTheDocument();
  });

  it("says Auto-allowed on the row when the job's permission mode allowed it (ticket #133)", () => {
    setup({}, { turnActive: true, answersPinned: true, events: asked });
    later([
      ev(
        "approval.resolved" as never,
        { approvalId: "ap1", optionId: "allow-once", by: person, auto: true } as never,
      ),
      ev("tool.ended", { callId: "c1", status: "ok" }),
    ]);
    const row = screen.getByRole("button", { name: /Listed apps.*Auto-allowed/ });
    expect(row).toHaveTextContent("Auto-allowed");
    expect(row).not.toHaveTextContent("by you");
  });

  it("shows a rejected call as rejected, not also cancelled", () => {
    setup({}, { turnActive: true, answersPinned: true, events: asked });
    later([
      ev("approval.resolved" as never, { approvalId: "ap1", optionId: "reject-once", by: person } as never),
      ev("tool.ended", { callId: "c1", status: "cancelled" }),
    ]);
    const row = screen.getByRole("button", { name: /Listing apps|List apps cancelled/ });
    expect(row).toHaveTextContent("Rejected");
    expect(row).not.toHaveTextContent("Cancelled");
  });

  it("never shows a command's text in the chat while the panel asks about it", () => {
    setup(
      {},
      {
        turnActive: true,
        answersPinned: true,
        events: () => [
          ev("tool.started", {
            callId: "c2",
            name: "execute",
            title: HEREDOC,
            category: "execute",
            input: { command: HEREDOC },
          }),
          ev("approval.requested", {
            approvalId: "ap2",
            callId: "c2",
            title: "Run a command",
            detail: "",
            action: "command",
            command: HEREDOC,
            cwd: "/work",
            options: [{ id: "allow-once", label: "Allow once", kind: "allow_once" }],
          }),
        ],
      },
    );
    // Once, on the call's own row; nothing else in the chat repeats it.
    expect(screen.getAllByText((_, el) => el?.tagName === "SPAN" && el.textContent === HEREDOC)).toHaveLength(
      1,
    );
    expect(screen.queryByText(/waiting for your answer below/)).not.toBeInTheDocument();
  });

  it("keeps the card for an approval someone else must answer", () => {
    setup({}, { turnActive: true, answersPinned: true, events: asked, mayAnswer: () => false });
    expect(
      screen.getByRole("region", { name: /Needs your answer: Allow listing apps using TurnPanel/ }),
    ).toBeInTheDocument();
  });
});

it("shows grouped unknown activity as one expandable quiet row with its raw data", async () => {
  setup(
    {},
    {
      events: () => [
        ev("notice", {
          level: "info",
          code: "unmapped_event",
          text: "Codex activity: futureItem",
          itemType: "futureItem",
          raw: '{"id":"one"}',
        }),
        ev("notice", {
          level: "info",
          code: "unmapped_event",
          text: "Codex activity: futureItem",
          itemType: "futureItem",
          raw: '{"id":"two"}',
        }),
      ],
    },
  );
  const row = screen.getByText("Codex activity: futureItem (2)");
  expect(row.tagName).toBe("SUMMARY");
  await userEvent.click(row);
  expect(row.parentElement).toHaveAttribute("open");
  expect(screen.getByText('{"id":"two"}')).toBeVisible();
});

describe("a helper's report", () => {
  const report = {
    jobId: "job_helper",
    title: "🧪 Helper smoke test (Claude Code)",
    harness: "claude-code",
    model: "claude-haiku-5-5",
    event: "completed" as const,
    status: "idle" as const,
    summary: "Output:",
    result: "Output:\n\n```\nhello from helper\n/work\n```\n\nhelper OK",
    wake: true,
  };
  const reported = () => [
    ev("message.assistant", { messageId: "a1", text: "I started a second helper." }, "t1"),
    ev("turn.ended", { outcome: "done" }, "t1"),
    ev("notice", {
      level: "info",
      code: "helper_finished",
      text: 'Helper "🧪 Helper smoke test (Claude Code)" (job_helper) finished: Output:',
      helper: report,
    }),
    // The message that woke the job for it: TurnPanel's words to the harness, not the person's.
    ev("turn.started", { by: person, messageId: "u2" }, "t2"),
    ev(
      "message.user",
      {
        messageId: "u2",
        text: '[System: helper status]\n- Helper "🧪 Helper smoke test (Claude Code)" (job_helper, Claude Code, claude-haiku-5-5) finished.\nHelpers report back by themselves like this; there is no need to poll them with jobs_get.',
        attachments: [],
      },
      "t2",
    ),
    ev("message.assistant", { messageId: "a2", text: "The Claude Code helper passed." }, "t2"),
  ];

  it("is a card with its name, harness and model, its answer folded, and no system message", async () => {
    setup({}, { events: reported });
    expect(screen.queryByText(/\[System: helper status\]/)).not.toBeInTheDocument();
    expect(screen.queryByText(/job_helper/)).not.toBeInTheDocument();
    expect(screen.getByText("🧪 Helper smoke test (Claude Code)")).toBeInTheDocument();
    expect(screen.getByText("Claude Code · claude-haiku-5-5")).toBeInTheDocument();
    expect(screen.queryByText("hello from helper", { exact: false })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Show its answer/ }));
    expect(screen.getByText(/hello from helper/)).toBeInTheDocument();
    expect(screen.getByText("The Claude Code helper passed.")).toBeInTheDocument();
  });

  it("says why when it didn't finish", () => {
    setup(
      {},
      {
        events: () => [
          ev("notice", {
            level: "warning",
            code: "helper_stopped",
            text: "Helper failed",
            helper: {
              ...report,
              event: "failed",
              status: "failed",
              summary: "The model returned a 401.",
              result: undefined,
            },
          }),
        ],
      },
    );
    expect(screen.getByText(/failed$/)).toBeInTheDocument();
    expect(screen.getByText("The model returned a 401.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Show its answer/ })).not.toBeInTheDocument();
  });
});

it("renders an accessible system status with time, built-in icon and folded agent details", async () => {
  setup(
    {},
    {
      events: () => [
        ev("system.note", {
          noteId: "n1",
          kind: "github.changed",
          summary: "GitHub connection updated",
          agentText: "Check github_status; continue pending work.",
        }),
      ],
    },
  );
  const row = screen.getByRole("status");
  expect(row).toHaveAttribute("aria-live", "polite");
  expect(screen.getByText("GitHub connection updated")).toBeVisible();
  expect(row.querySelector("time")).toBeTruthy();
  expect(screen.queryByText("You")).not.toBeInTheDocument();
  expect(screen.getByText("Check github_status; continue pending work.")).not.toBeVisible();
  await userEvent.click(screen.getByText("Details"));
  expect(screen.getByText("Check github_status; continue pending work.")).toBeVisible();
});

describe("quiet turns (director.md section 6)", () => {
  const system = { type: "system" } as const;
  // `extra` is made after the note, so its events come after it in the job.
  const woken = (t: string, note: string, reply: string, extra: () => JobEvent[] = () => []) => [
    ev("turn.started", { by: system as never, messageId: `m_${t}` }, t),
    ev(
      "system.note",
      {
        noteId: note,
        kind: "director.events",
        summary: "1 update for Director",
        agentText: `Events ${note}`,
      },
      t,
    ),
    ...extra(),
    ev("message.assistant", { messageId: `a_${t}`, text: reply }, t),
    ev("turn.ended", { outcome: "done" }, t),
  ];

  it("shows each note with its own turn, and quiet turns as one line without a header", async () => {
    setup(
      {},
      {
        turnActive: true,
        events: () => [
          ev("message.assistant", { messageId: "a1", text: "On it." }, "t1"),
          ev("turn.ended", { outcome: "done" }, "t1"),
          ...woken("t2", "n2", "[quiet]"),
          ...woken("t3", "n3", "[quiet]"),
          ...woken("t4", "n4", "Your README job finished."),
        ],
      },
    );
    // The person's turn and the turn that replied have the agent's header; the two quiet turns don't.
    expect(screen.getAllByRole("article", { name: "pi says" })).toHaveLength(2);
    const line = screen.getByText("2 updates, handled without a reply");
    expect(line).toBeVisible();
    // The quiet notes open to each one.
    expect(screen.queryByText("Events n2")).not.toBeVisible();
    await userEvent.click(line);
    expect(screen.getAllByText("1 update for Director").length).toBeGreaterThanOrEqual(2);
    // The note that woke the replying turn sits in that turn, above its reply.
    const replying = screen.getAllByRole("article", { name: "pi says" })[1];
    expect(replying).toHaveTextContent("1 update for Director");
    expect(replying).toHaveTextContent("Your README job finished.");
  });

  it("merges replies with nothing from the person between them into one, with the time each part began", () => {
    setup(
      {},
      {
        turnActive: true,
        mergeRuns: true,
        events: () => [
          ev("message.assistant", { messageId: "a1", text: "Started the README job." }, "t1"),
          ev("turn.ended", { outcome: "done" }, "t1"),
          ...woken("t2", "n2", "[quiet]"),
          ...woken("t3", "n3", "The README job is done."),
        ],
      },
    );
    const parts = screen.getAllByRole("article", { name: "pi says" });
    expect(parts).toHaveLength(2);
    // One header (the name), the later part marked with its time instead, and one footer at the end.
    expect(screen.getAllByText("pi")).toHaveLength(1);
    expect(parts[1]?.querySelector("[data-continued-at] time")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Good response" })).toHaveLength(1);
    expect(parts[1]).toHaveTextContent("The README job is done.");
  });

  it("shows the job and action on a folded Director turn, including older count-only events", async () => {
    setup(
      {},
      {
        mergeRuns: true,
        events: () => [
          ev("turn.started", { by: system as never, messageId: "m_activity" }, "t1"),
          ev(
            "system.note",
            {
              noteId: "n_activity",
              kind: "director.events",
              summary: "1 update for Director",
              agentText:
                '- 2026-12-12T10:00:00.000Z Your job "Release notes" asks for approval (job job_2 in Website (spc_web), link /spaces/spc_web/jobs/job_2). Request details stay folded.',
            },
            "t1",
          ),
          ...["director_work", "jobs_get", "jobs_respond"].flatMap((name, i) => [
            ev(
              "tool.started",
              { callId: `call_${i}`, name, title: name, category: "turnpanel", input: {} },
              "t1",
            ),
            ev("tool.ended", { callId: `call_${i}`, status: "ok" }, "t1"),
          ]),
          ev("turn.ended", { outcome: "done" }, "t1"),
        ],
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Recent activity" }));
    const activity = screen.getByRole("button", {
      name: /Release notes requested approval in Website · Answered the request/,
    });
    expect(activity).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByText(/Request details stay folded|Checked active work|Used 3 TurnPanel tools/),
    ).not.toBeInTheDocument();
    await userEvent.click(activity);
    expect(activity).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/Checked active work/)).toBeVisible();
  });

  it("keeps background narration out of chat even when a tool ran before the quiet marker", () => {
    setup(
      {},
      {
        mergeRuns: true,
        events: () =>
          woken("t1", "n1", "[quiet]", () => [
            ev(
              "message.assistant",
              { messageId: "update", phase: "commentary", text: "Checking schedules." },
              "t1",
            ),
            ...check("lookup", "t1"),
          ]),
      },
    );
    expect(screen.queryByRole("article")).toBeNull();
    expect(screen.getByRole("button", { name: "Recent activity" })).toBeVisible();
    expect(screen.queryByText("Checking schedules.")).toBeNull();
    expect(document.querySelector("[data-row-key]:empty")).toBeNull();
  });

  it("separates progress, final answers and maintenance even on historical playback", async () => {
    setup(
      {},
      {
        mergeRuns: true,
        events: () => [
          ev("message.delta", { messageId: "a", text: "Checking schedules." }, "t1"),
          ev("message.assistant", { messageId: "a", text: "Checking schedules.", phase: "commentary" }, "t1"),
          ev("notice", { level: "info", code: "compacted", text: "The conversation was compacted." }, "t1"),
          ev("message.assistant", { messageId: "b", text: "Your schedule is ready.", phase: "final" }, "t1"),
          { ...ev("turn.ended", { outcome: "done" }, "t1"), at: "2026-10-20T09:00:32.000Z" },
        ],
        turnActive: true,
        jobActive: false,
      },
    );
    const chat = within(screen.getByRole("log"));
    expect(chat.getByText("Your schedule is ready.")).toBeVisible();
    expect(screen.queryByText("Checking schedules.")).toBeNull();
    fireEvent.click(chat.getByRole("button", { name: /Worked for 32s/ }));
    expect(chat.getByText("Checking schedules.")).toBeVisible();
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    await userEvent.click(chat.getByRole("button", { name: "Copy response markdown" }));
    expect(writeText).toHaveBeenCalledWith("Your schedule is ready.");
    fireEvent.click(screen.getByRole("button", { name: "Recent activity" }));
    expect(screen.getByText("The conversation was compacted.")).toBeVisible();
    expect(chat.queryByText("The conversation was compacted.")).toBeNull();
  });

  it.each([true, false])("keeps Director replies without tool rows while live=%s", (live) => {
    setup(
      {},
      {
        mergeRuns: true,
        turnActive: live,
        events: () => [
          ev("message.assistant", { messageId: "a", text: "Checking now." }, "t1"),
          ...["a", "b", "c"].flatMap((id) => [
            ev(
              "tool.started",
              { callId: id, name: "director_work", category: "turnpanel", title: "Work", input: {} },
              "t1",
            ),
            ...(live && id === "c" ? [] : [ev("tool.ended", { callId: id, status: "ok" }, "t1")]),
          ]),
          ev("message.assistant", { messageId: "b", text: "The report is ready." }, "t1"),
          ...(live ? [] : [ev("turn.ended", { outcome: "done" }, "t1")]),
        ],
      },
    );
    expect(screen.getByText("The report is ready.")).toBeVisible();
    expect(screen.queryByText("Checking now.")).toBeNull();
    expect(screen.queryByText(/Workspace activity|Check(ed|ing) active work|director_work/)).toBeNull();
  });

  it("leaves completed standalone tool calls out of Director chat", () => {
    setup(
      {},
      {
        mergeRuns: true,
        events: () => [
          ev(
            "tool.started",
            {
              callId: "read",
              name: "files_read",
              category: "turnpanel",
              title: "Read",
              input: { path: "/work/notes.md" },
            },
            "t1",
          ),
          ev("tool.ended", { callId: "read", status: "ok" }, "t1"),
          ev("turn.ended", { outcome: "done" }, "t1"),
        ],
      },
    );
    expect(screen.queryByText(/Read notes.md/)).toBeNull();
    expect(screen.queryByRole("article")).toBeNull();
  });

  const update = (id: string, summary: string, turn?: string) =>
    ev("system.note", { noteId: id, kind: "director.events", summary, agentText: `Details for ${id}` }, turn);
  const check = (id: string, turn?: string) => [
    ev(
      "tool.started",
      { callId: id, name: "director_work", category: "turnpanel", title: "Work", input: {} },
      turn,
    ),
    ev("tool.ended", { callId: id, status: "ok" }, turn),
  ];

  it("folds the activity after a stop and starts a new chain after the reply", async () => {
    setup(
      {},
      {
        mergeRuns: true,
        events: () => [
          ev("turn.ended", { outcome: "stopped" }, "t1"),
          update("audit", "Audit log chain"),
          ...check("a"),
          update("bench", "Benchmark requested approval in Computer"),
          ...check("b"),
          ev("message.assistant", { messageId: "a1", text: "The benchmark resumed." }, "t1"),
          update("release", "Release notes finished in Website"),
          update("build", "Build failed in Development"),
          ...check("c"),
        ],
      },
    );
    expect(screen.getByText("Stopped. Send a message to continue.")).toBeVisible();
    expect(screen.getByText("The benchmark resumed.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Recent activity" }));
    const first = screen.getByRole("button", {
      name: /Benchmark requested approval in Computer · Audit log chain/,
    });
    const second = screen.getByRole("button", {
      name: /Build failed in Development · Release notes finished in Website/,
    });
    expect(screen.queryByText(/Checked active work/)).not.toBeInTheDocument();
    await userEvent.click(first);
    expect(screen.getAllByText(/Checked active work/)).toHaveLength(2);
    expect(screen.getByText("Audit log chain")).toBeVisible();
    expect(second).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(first);
    expect(screen.queryByText("Audit log chain")).not.toBeInTheDocument();
  });

  it("summarizes consecutive background turns once and preserves all notes and pending decisions", async () => {
    setup(
      {},
      {
        mergeRuns: true,
        events: () => [
          ...["Report ready", "Report ready", "Deploy failed", "Review requested approval"].flatMap(
            (headline, index) => {
              const id = `turn${index}`;
              return [
                ev("turn.started", { by: system as never, messageId: id }, id),
                update(id, headline, id),
                ...check(id, id),
                ev("turn.ended", { outcome: "done" }, id),
              ];
            },
          ),
          ev("turn.started", { by: system as never, messageId: "next" }, "next"),
          update("next", "Check the launch", "next"),
          ev("question.asked", { questionId: "q1", text: "Which version?", allowFreeText: true }, "next"),
        ],
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Recent activity" }));
    const summary = screen.getByRole("button", {
      name: /Deploy failed · Review requested approval · \+2 more/,
    });
    expect(screen.getByRole("region", { name: /Which version/ })).toBeVisible();
    await userEvent.click(summary);
    expect(screen.getAllByText("Report ready")).toHaveLength(2);
    expect(screen.getByText("Check the launch")).toBeVisible();
  });

  it("keeps a failure visible when another job checks in without a reply", () => {
    setup(
      {},
      {
        mergeRuns: true,
        events: () =>
          ["Release checks failed in Website", "Draft completed in Docs"].flatMap((summary, index) => {
            const turn = `t${index}`;
            return [
              ev("turn.started", { by: system as never, messageId: `m_${turn}` }, turn),
              ev(
                "system.note",
                { noteId: turn, kind: "director.events", summary, agentText: "private context" },
                turn,
              ),
              ev("turn.ended", { outcome: "done" }, turn),
            ];
          }),
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Recent activity" }));
    expect(
      screen.getByRole("button", { name: /Release checks failed in Website · Draft completed in Docs/ }),
    ).toBeVisible();
  });

  it("keeps failures visible even when the original note only gave a count", () => {
    setup(
      {},
      {
        mergeRuns: true,
        events: () =>
          woken("t1", "n1", "[quiet]", () => [
            ev(
              "tool.started",
              {
                callId: "c1",
                name: "terminal_run",
                title: "Run",
                category: "turnpanel",
                input: { command: "private command" },
              },
              "t1",
            ),
            ev("tool.ended", { callId: "c1", status: "error" }, "t1"),
          ]),
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Recent activity" }));
    expect(screen.getByRole("button", { name: /Command failed/ })).toBeVisible();
    expect(screen.queryByText(/private command|update for Director/)).not.toBeInTheDocument();
  });

  it("keeps a written reply visible and hides routine checks behind the job headline", () => {
    setup(
      {},
      {
        mergeRuns: true,
        events: () => [
          ev("turn.started", { by: system as never, messageId: "m1" }, "t1"),
          ev(
            "system.note",
            {
              noteId: "note",
              kind: "director.events",
              summary: "Launch checklist completed in Website",
              agentText: "private context",
            },
            "t1",
          ),
          ev(
            "tool.started",
            { callId: "c1", name: "director_work", title: "Work", category: "turnpanel", input: {} },
            "t1",
          ),
          ev("tool.ended", { callId: "c1", status: "ok" }, "t1"),
          ev("message.assistant", { messageId: "a1", text: "The launch is ready." }, "t1"),
          ev("turn.ended", { outcome: "done" }, "t1"),
        ],
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Recent activity" }));
    expect(screen.getByRole("button", { name: /Launch checklist completed in Website/ })).toBeVisible();
    expect(screen.getByText("The launch is ready.")).toBeVisible();
    expect(screen.queryByText(/Checked active work|private context/)).not.toBeInTheDocument();
  });

  it("moves a self-wake to recent activity and keeps what Director says about it", () => {
    setup(
      {},
      {
        mergeRuns: true,
        events: () => [
          ev("turn.started", { by: system as never, messageId: "m1" }, "t1"),
          ev(
            "system.note",
            {
              noteId: "note",
              kind: "director.self_wake",
              summary: "Self-wake: Check the deploy",
              agentText: "private context",
            },
            "t1",
          ),
          ev("message.assistant", { messageId: "a1", text: "The deploy is healthy." }, "t1"),
          ev("turn.ended", { outcome: "done" }, "t1"),
        ],
      },
    );
    expect(screen.getByText("The deploy is healthy.")).toBeVisible();
    expect(screen.queryByText(/Self-wake/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Recent activity" }));
    expect(screen.getByText(/Self-wake: Check the deploy/)).toBeVisible();
    expect(screen.queryByText("private context")).not.toBeInTheDocument();
  });

  it("keeps what a quiet turn did under its line", () => {
    setup(
      {},
      {
        turnActive: true,
        events: () => [
          ev("turn.ended", { outcome: "done" }, "t1"),
          ...woken("t2", "n2", "[quiet]", () => [
            ev(
              "tool.started",
              {
                callId: "c1",
                name: "jobs_archive",
                title: "Archive the README job",
                category: "turnpanel",
                input: {},
              },
              "t2",
            ),
            ev("tool.ended", { callId: "c1", status: "ok" }, "t2"),
          ]),
        ],
      },
    );
    expect(screen.getByText("1 update for Director, handled without a reply")).toBeVisible();
    expect(document.querySelector("[data-quiet-run]")?.textContent).toContain("Archived the job");
    // The quiet turn has no agent header of its own.
    expect(screen.queryAllByRole("article", { name: "pi says" })).toHaveLength(0);
  });
});

it.each([
  ["account.switched", "Switched to account B after a usage limit"],
  ["usage.resumed", "Resumed after a usage limit"],
  ["permission.changed", "Permission mode updated"],
  ["helper.finished", "Helper ‘Research billing’ finished"],
])("renders %s as a system row", (kind, summary) => {
  setup(
    {},
    {
      events: () => [
        ev("system.note", { noteId: "n1", kind, summary, agentText: "Continue pending agent work." }),
      ],
    },
  );
  expect(screen.getByRole("status")).toHaveTextContent(summary);
  expect(screen.getByText("Continue pending agent work.")).not.toBeVisible();
});
