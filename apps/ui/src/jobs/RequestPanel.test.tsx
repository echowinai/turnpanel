import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { Responder } from "./Approvals";
import type { RequestHost } from "./RequestCard";
import {
  answerOf,
  keysOf,
  pendingForYou,
  previewDiff,
  promptsOf,
  RequestPanel,
  RequestStrip,
  slotFor,
  useAnswered,
} from "./RequestPanel";
import type { Item, ToolCall } from "./transcript";

type Approval = Extract<Item, { type: "approval" }>;

const approval = (id: string, title: string, extra: Partial<Approval> = {}): Approval => ({
  type: "approval",
  key: `p:${id}`,
  approvalId: id,
  title,
  detail: "",
  options: [
    { id: `${id}_allow`, label: "Allow once", kind: "allow_once" },
    { id: `${id}_deny`, label: "Deny", kind: "reject_once" },
  ],
  ...extra,
});

const question: Item = {
  type: "question",
  key: "q:q1",
  questionId: "q1",
  text: "Which folder?",
  choices: ["notes", "drafts"],
  allowFreeText: false,
};

const install: Item = {
  type: "request",
  key: "r:apr_1",
  requestId: "apr_1",
  request: {
    kind: "app_install",
    appId: "app_reading",
    name: "Reading tracker",
    version: "0.2.0",
    updated: false,
    manifestHash: "hash-1",
    capabilities: [{ capability: "storage", description: "Keep its own data", added: false }],
  },
};

const consent = (runAs: string): Item => ({
  type: "request",
  key: `r:${runAs}`,
  requestId: `apr_${runAs}`,
  request: {
    kind: "automation_consent",
    automationId: "aut_weekly",
    name: "Weekly report",
    triggerSummary: "Every Monday at 8:00",
    actionType: "job",
    runAs: { type: "person", id: runAs },
    runAsName: "Sam Rivera",
  },
});

function responder(overrides: Partial<Responder> = {}): Responder {
  return { personId: "usr_sam", mayAnswer: () => true, respond: vi.fn(async () => ({})), ...overrides };
}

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

type Question = Extract<Item, { type: "question" }>;

const ask = (id: string, text: string, extra: Partial<Question> = {}): Question => ({
  type: "question",
  key: `q:${id}`,
  questionId: id,
  text,
  allowFreeText: true,
  ...extra,
});

function Panel({
  items,
  r,
  h,
  extra,
}: {
  items: Item[];
  r: Responder;
  h: RequestHost;
  extra: { focusId?: string; onReplyInstead?: () => void };
}) {
  const { open, answered } = useAnswered(promptsOf(pendingForYou(items, r, h)));
  return (
    <RequestPanel
      prompts={open}
      items={items}
      responder={r}
      requestHost={h}
      harnessLabel="Claude Code"
      focusId={extra.focusId}
      onReplyInstead={extra.onReplyInstead}
      onAnswered={answered}
    />
  );
}

function panel(
  items: Item[],
  r = responder(),
  h = host(),
  extra: { focusId?: string; onReplyInstead?: () => void } = {},
) {
  const ui = (now: Item[]) => (
    <MemoryRouter>
      <Panel items={now} r={r} h={h} extra={extra} />
    </MemoryRouter>
  );
  const view = render(ui(items));
  return { ...view, update: (now: Item[]) => view.rerender(ui(now)) };
}

const region = () => screen.getByRole("region");

describe("what waits on this person", () => {
  it("is every unanswered approval, question and request they can answer, in the job's order", () => {
    const answered = approval("ap0", "Old one", {
      resolved: { optionId: "ap0_allow", by: { type: "person", id: "usr_sam" } },
    });
    const items = [answered, approval("ap1", "Run a command"), question, install, consent("usr_sam")];
    expect(pendingForYou(items, responder(), host()).map((i) => i.key)).toEqual([
      "p:ap1",
      "q:q1",
      "r:apr_1",
      "r:usr_sam",
    ]);
  });

  it("leaves out what only someone else can answer", () => {
    const items = [
      approval("ap1", "Their sign-in", { forPerson: { type: "person", id: "usr_priya" } }),
      install,
      consent("usr_priya"),
    ];
    const r = responder({ mayAnswer: (p) => !p || p.id === "usr_sam" });
    expect(pendingForYou(items, r, host({ mayInstall: false }))).toEqual([]);
    expect(pendingForYou([question], responder({ mayAnswer: () => false }), host())).toEqual([]);
  });

  it("puts questions asked together in one prompt, and keeps the rest one each", () => {
    const items = [
      ask("q1", "Which folder?", { groupId: "g1" }),
      approval("ap1", "Run a command"),
      ask("q2", "Which format?", { groupId: "g1" }),
      ask("q3", "Anything else?"),
    ];
    const prompts = promptsOf(pendingForYou(items, responder(), host()));
    expect(prompts.map((p) => [p.kind, p.key])).toEqual([
      ["questions", "q:q1"],
      ["approval", "p:ap1"],
      ["questions", "q:q3"],
    ]);
    expect(prompts[0]?.kind === "questions" && prompts[0].items.map((q) => q.questionId)).toEqual([
      "q1",
      "q2",
    ]);
  });
});

describe("the composer's place", () => {
  const prompts = promptsOf(pendingForYou([approval("ap1", "Run a command")], responder(), host()));
  const more = promptsOf(
    pendingForYou([approval("ap1", "Run a command"), approval("ap2", "Edit a file")], responder(), host()),
  );

  it("is the composer when nothing waits, and the request while something does", () => {
    expect(slotFor([], null)).toBe("composer");
    expect(slotFor(prompts, null)).toBe("request");
  });

  it("is the composer with a reminder after Reply instead, until a new request comes", () => {
    const replying = keysOf(prompts);
    expect(slotFor(prompts, replying)).toBe("reply");
    // A new request brings the panel back; so does the strip's Show (replying cleared).
    expect(slotFor(more, replying)).toBe("request");
    expect(slotFor(prompts, null)).toBe("request");
    // Answered meanwhile: the composer alone.
    expect(slotFor([], replying)).toBe("composer");
  });
});

describe("the request panel", () => {
  it("shows nothing when nothing waits", () => {
    const { container } = panel([
      approval("ap1", "Done", { resolved: { optionId: "ap1_allow", by: "timeout" } }),
    ]);
    expect(container).toBeEmptyDOMElement();
  });

  it("names what is asked, shows the command in mono, takes focus and answers", async () => {
    const r = responder();
    panel([approval("ap1", "Run rm", { detail: "rm -rf old\nIt cleans up." })], r);
    expect(region()).toHaveAccessibleName("Run rm");
    expect(within(region()).getByText("Permission request")).toBeInTheDocument();
    expect(within(region()).getByText("rm -rf old").tagName).toBe("PRE");
    expect(within(region()).getByText("It cleans up.")).toBeInTheDocument();
    expect(within(region()).queryByText(/^\d+ of \d+$/)).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Run rm" })).toHaveFocus();
    expect(screen.getByText("Claude Code needs your answer.")).toBeInTheDocument();
    await userEvent.click(within(region()).getByRole("button", { name: "Allow once" }));
    expect(r.respond).toHaveBeenCalledWith({ requestId: "ap1", optionId: "ap1_allow" });
    // It leaves at once, before the event that records the answer arrives: no second press.
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
  });

  it("keeps a failed answer on screen with the error", async () => {
    const r = responder({ respond: vi.fn(async () => Promise.reject(new Error("The harness stopped."))) });
    panel([approval("ap1", "Run rm")], r);
    await userEvent.click(within(region()).getByRole("button", { name: "Deny" }));
    expect(within(region()).getByText("The harness stopped.")).toBeInTheDocument();
  });

  it("sends a note with a denial where the harness takes one", async () => {
    const r = responder();
    const options = [
      { id: "allow_once", label: "Allow once", kind: "allow_once" as const },
      { id: "allow_always", label: "Always allow", kind: "allow_always" as const },
      { id: "reject_once", label: "Reject", kind: "reject_once" as const, feedback: true },
    ];
    panel([approval("ap1", "Run rm", { options })], r);
    expect(within(region()).getByRole("button", { name: "Always allow" })).toBeInTheDocument();
    await userEvent.click(within(region()).getByRole("button", { name: "Deny with a note" }));
    const note = within(region()).getByRole("textbox", { name: "Tell it what to do instead" });
    expect(note).toHaveFocus();
    await userEvent.type(note, "Move it to the archive instead");
    await userEvent.click(within(region()).getByRole("button", { name: "Deny and send" }));
    expect(r.respond).toHaveBeenCalledWith({
      requestId: "ap1",
      optionId: "reject_once",
      answer: "Move it to the archive instead",
    });
  });

  it("brings focus to Deny on Escape without deciding anything", async () => {
    const r = responder();
    panel([approval("ap1", "Run rm")], r);
    await userEvent.keyboard("{Escape}");
    expect(within(region()).getByRole("button", { name: "Deny" })).toHaveFocus();
    expect(r.respond).not.toHaveBeenCalled();
  });

  it("shows a plan as text to read, with its own words for the choices", () => {
    panel([
      approval("ap1", "Approve this plan?", {
        plan: true,
        detail: "## Steps\n\n1. Read the notes",
        options: [
          { id: "allow_once", label: "Approve plan", kind: "allow_once" },
          { id: "reject_once", label: "Keep planning", kind: "reject_once", feedback: true },
        ],
      }),
    ]);
    expect(within(region()).getByText("Plan approval")).toBeInTheDocument();
    expect(within(region()).getByRole("heading", { name: "Steps" })).toBeInTheDocument();
    expect(within(region()).getByRole("button", { name: "Give feedback" })).toBeInTheDocument();
  });

  it("previews the change an edit asks for", () => {
    const call: ToolCall = {
      type: "tool",
      key: "t:c1",
      callId: "c1",
      name: "Edit",
      title: "Edit notes.md",
      category: "edit",
      input: { file_path: "/work/notes.md", old_string: "old line", new_string: "new line" },
      locations: [],
      status: "running",
      startedAt: "2026-10-20T09:00:00.000Z",
      output: "",
    };
    expect(previewDiff(call)).toEqual([{ path: "/work/notes.md", before: "old line", after: "new line" }]);
    panel([call, approval("ap1", "Allow Edit: notes.md", { callId: "c1", detail: "/work/notes.md" })]);
    expect(within(region()).getByRole("heading", { name: "Allow Edit: notes.md" })).toBeInTheDocument();
    expect(within(region()).getByText("/work/notes.md")).toBeInTheDocument();
    expect(within(region()).getByText("+1")).toBeInTheDocument();
  });

  it("shows a multi-line command whole, in a code block, with its folder and every option (ticket #80)", async () => {
    const heredoc = [
      "python3 - <<'PY'",
      "import openpyxl",
      "for name in wb.sheetnames:",
      "    ws=wb[name]",
      "    print(name)",
      "PY",
    ].join("\n");
    const r = responder();
    panel(
      [
        approval("ap1", "Run a command", {
          action: "command",
          command: heredoc,
          cwd: "/work",
          options: [
            { id: "allow-once", label: "Allow once", kind: "allow_once" },
            { id: "allow-always", label: "Always allow this command", kind: "allow_always" },
            { id: "reject-once", label: "Reject", kind: "reject_once" },
          ],
        }),
      ],
      r,
    );
    expect(screen.getByRole("heading", { name: "Run a command" })).toBeInTheDocument();
    const code = within(region()).getByText((_, el) => el?.tagName === "PRE");
    // The real line breaks and indentation, exactly as it will run.
    expect(code.textContent).toBe(heredoc);
    expect(code.className).toContain("font-mono");
    expect(within(region()).getByText("/work")).toBeInTheDocument();
    for (const name of ["Allow once", "Always allow this command", "Reject"])
      expect(within(region()).getByRole("button", { name })).toBeInTheDocument();
    await userEvent.click(within(region()).getByRole("button", { name: "Always allow this command" }));
    expect(r.respond).toHaveBeenCalledWith({ requestId: "ap1", optionId: "allow-always" });
  });

  it("shows a tool's arguments, and an edit's path and change from the request itself", () => {
    panel([
      approval("ap1", "Use turnpanel: apps_list", { action: "tool", arguments: '{\n  "limit": 5\n}' }),
      approval("ap2", "Edit a file", {
        action: "edit",
        path: "/work/notes.md",
        diff: [{ path: "/work/notes.md", before: "old line\n", after: "new line\n" }],
      }),
    ]);
    expect(screen.getByRole("heading", { name: "Allow listing apps using TurnPanel" })).toBeInTheDocument();
    expect(within(region()).getByText((_, el) => el?.tagName === "PRE").textContent).toBe(
      '{\n  "limit": 5\n}',
    );
  });

  it("goes through several one at a time, 1 of 3, and moves on as each is answered", async () => {
    const r = responder();
    const items: Item[] = [approval("ap1", "First command"), approval("ap2", "Second command"), question];
    const view = panel(items, r);
    expect(within(region()).getByText("1 of 3")).toBeInTheDocument();
    expect(region()).toHaveAccessibleName("First command");
    await userEvent.click(screen.getByRole("button", { name: "Next request" }));
    expect(region()).toHaveAccessibleName("Second command");
    await userEvent.click(screen.getByRole("button", { name: "Next request" }));
    expect(region()).toHaveAccessibleName("Which folder?");
    // It wraps round.
    await userEvent.click(screen.getByRole("button", { name: "Next request" }));
    expect(region()).toHaveAccessibleName("First command");
    await userEvent.click(screen.getByRole("button", { name: "Previous request" }));
    expect(within(region()).getByText("3 of 3")).toBeInTheDocument();

    // Answered elsewhere (another tab): it leaves, and the one before it is now the last.
    const answeredQuestion = {
      ...question,
      resolved: { answer: "drafts", by: { type: "person", id: "usr_sam" } },
    } as Item;
    view.update([approval("ap1", "First command"), approval("ap2", "Second command"), answeredQuestion]);
    expect(within(region()).getByText("2 of 2")).toBeInTheDocument();
    expect(region()).toHaveAccessibleName("Second command");
    await userEvent.click(within(region()).getByRole("button", { name: "Allow once" }));
    expect(r.respond).toHaveBeenCalledWith({ requestId: "ap2", optionId: "ap2_allow" });
    expect(region()).toHaveAccessibleName("First command");
    expect(within(region()).queryByText(/^\d+ of \d+$/)).not.toBeInTheDocument();
  });

  it("opens on the one a notification pointed at", async () => {
    panel([approval("ap1", "First command"), approval("ap2", "Second command")], responder(), host(), {
      focusId: "ap2",
    });
    expect(region()).toHaveAccessibleName("Second command");
    // The person can still page away from it.
    await userEvent.click(screen.getByRole("button", { name: "Next request" }));
    expect(region()).toHaveAccessibleName("First command");
  });

  it("focuses the exact question in a group without answering it", () => {
    const r = responder();
    panel([ask("q1", "First?", { groupId: "g" }), ask("q2", "Second?", { groupId: "g" })], r, host(), {
      focusId: "q2",
    });
    expect(document.activeElement).toHaveAttribute("data-question-id", "q2");
    expect(r.respond).not.toHaveBeenCalled();
  });

  it("asks questions asked together on one page, with multi-select, descriptions and Other", async () => {
    const r = responder();
    panel(
      [
        ask("q1", "Which folders?", {
          groupId: "g1",
          header: "Folders",
          choices: ["notes", "drafts", "archive"],
          choiceDescriptions: ["Your notes", "Work in progress", ""],
          multiSelect: true,
        }),
        ask("q2", "Which format?", { groupId: "g1", choices: ["Markdown", "PDF"] }),
      ],
      r,
    );
    expect(within(region()).getByText("2 questions")).toBeInTheDocument();
    expect(within(region()).getByText("Work in progress")).toBeInTheDocument();
    const send = within(region()).getByRole("button", { name: "Send answers" });
    expect(send).toBeDisabled();
    await userEvent.click(within(region()).getByRole("checkbox", { name: /notes/ }));
    await userEvent.click(within(region()).getByRole("checkbox", { name: /drafts/ }));
    await userEvent.type(
      within(region()).getByRole("textbox", { name: "Other answer to: Which folders?" }),
      "inbox",
    );
    expect(within(region()).getByText("1 of 2 answered")).toBeInTheDocument();
    // Number keys pick within the list that has focus.
    within(region())
      .getByRole("radio", { name: /Markdown/ })
      .focus();
    await userEvent.keyboard("2");
    expect(within(region()).getByRole("radio", { name: /PDF/ })).toHaveAttribute("aria-checked", "true");
    await userEvent.keyboard("{Enter}");
    expect(r.respond).toHaveBeenNthCalledWith(1, { requestId: "q1", answer: "notes, drafts, inbox" });
    expect(r.respond).toHaveBeenNthCalledWith(2, { requestId: "q2", answer: "PDF" });
  });

  it("takes a typed answer where there are no choices", async () => {
    const r = responder();
    panel([ask("q1", "What should the report be called?")], r);
    await userEvent.type(
      screen.getByRole("textbox", { name: "What should the report be called?" }),
      "Weekly{Enter}",
    );
    expect(r.respond).toHaveBeenCalledWith({ requestId: "q1", answer: "Weekly" });
  });

  it("offers Reply instead where a message can be sent", async () => {
    const onReplyInstead = vi.fn();
    panel([question], responder(), host(), { onReplyInstead });
    await userEvent.click(screen.getByRole("button", { name: "Reply instead" }));
    expect(onReplyInstead).toHaveBeenCalled();
  });

  it("decides requests too", async () => {
    const h = host();
    panel([install], responder(), h);
    expect(within(region()).getByText("Install request")).toBeInTheDocument();
    await userEvent.click(within(region()).getByRole("button", { name: "Approve and install" }));
    expect(h.approveApp).toHaveBeenCalledWith({ appId: "app_reading", manifestHash: "hash-1" });
  });
});

const leftOpen = (requestId = "req_clean"): Item => ({
  type: "request",
  key: `r:${requestId}`,
  requestId,
  request: {
    kind: "job_cleanup",
    jobId: "job_report",
    items: [
      { id: "terminal:term_dev", kind: "terminal", title: "npm run dev", why: "port" },
      { id: "terminal:term_repl", kind: "terminal", title: "python3", why: "waiting" },
      { id: "tab:t3", kind: "tab", title: "Garden Shop", why: "open" },
    ],
  },
});

describe("what a job left open (ticket #228)", () => {
  it("lists each item with why it is still open, and Close all closes every one", async () => {
    const h = host();
    panel([leftOpen()], responder(), h);
    expect(within(region()).getByText("Left open")).toBeInTheDocument();
    expect(
      within(region()).getByRole("heading", { name: "This job left 2 terminals and 1 browser tab open" }),
    ).toBeInTheDocument();
    expect(within(region()).getByText("A server is listening on a port")).toBeInTheDocument();
    expect(within(region()).getByText("Waiting for input")).toBeInTheDocument();
    await userEvent.click(within(region()).getByRole("button", { name: "Close all" }));
    expect(h.cleanup).toHaveBeenCalledWith({
      requestId: "req_clean",
      close: ["terminal:term_dev", "terminal:term_repl", "tab:t3"],
    });
  });

  it("closes only the checked items, and Keep open closes nothing", async () => {
    const h = host();
    const view = panel([leftOpen()], responder(), h);
    await userEvent.click(within(region()).getByRole("checkbox", { name: /npm run dev/ }));
    await userEvent.click(within(region()).getByRole("button", { name: "Close 2" }));
    expect(h.cleanup).toHaveBeenLastCalledWith({
      requestId: "req_clean",
      close: ["terminal:term_repl", "tab:t3"],
    });
    view.unmount();
    panel([leftOpen("req_two")], responder(), h);
    await userEvent.click(within(region()).getByRole("button", { name: "Keep open" }));
    expect(h.cleanup).toHaveBeenLastCalledWith({ requestId: "req_two", close: [] });
  });

  it("says what was left open in the reminder after Reply instead, not that the job waits", () => {
    render(
      <RequestStrip
        prompts={promptsOf([leftOpen() as never])}
        harnessLabel="Claude Code"
        onShow={() => {}}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Claude Code left 2 terminals and 1 browser tab open",
    );
  });

  it("is only for someone who may close them, and leaves the chat once decided or withdrawn", () => {
    expect(pendingForYou([leftOpen()], responder(), host({ mayCleanup: false }))).toEqual([]);
    const decided = {
      ...(leftOpen() as Extract<Item, { type: "request" }>),
      resolved: { outcome: "superseded" as const, by: "system" as const },
    };
    expect(pendingForYou([decided], responder(), host())).toEqual([]);
  });
});

describe("answers", () => {
  const q = ask("q1", "Which?", { choices: ["a", "b", "c"] });
  it("are the one choice, or the Other text", () => {
    expect(answerOf(q, { picked: ["b"], other: "", otherOn: false })).toBe("b");
    expect(answerOf(q, { picked: [], other: " mine ", otherOn: true })).toBe("mine");
    expect(answerOf(q, { picked: [], other: "", otherOn: false })).toBe("");
  });
  it("join the picked choices in their order for multi-select", () => {
    const multi = { ...q, multiSelect: true };
    expect(answerOf(multi, { picked: ["c", "a"], other: "z", otherOn: true })).toBe("a, c, z");
  });
});

describe("the reminder after Reply instead", () => {
  it("says what still waits and goes back to it", async () => {
    const onShow = vi.fn();
    const prompts = promptsOf(pendingForYou([approval("ap1", "Run rm"), question], responder(), host()));
    render(<RequestStrip prompts={prompts} harnessLabel="Codex" onShow={onShow} />);
    expect(screen.getByRole("status")).toHaveTextContent("Codex is waiting on 2 requests");
    await act(async () => userEvent.click(screen.getByRole("button", { name: "Show" })));
    expect(onShow).toHaveBeenCalled();
  });
});
