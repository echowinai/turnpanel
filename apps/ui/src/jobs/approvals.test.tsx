import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApprovalCard, QuestionCard, type Responder } from "./Approvals";
import type { Item } from "./transcript";

type Approval = Extract<Item, { type: "approval" }>;

const approval: Approval = {
  type: "approval",
  key: "p:ap1",
  approvalId: "ap1",
  title: "Run a command",
  detail: "rm -rf build",
  options: [
    { id: "o_allow", label: "Allow once", kind: "allow_once" },
    { id: "o_always", label: "Allow for this job", kind: "allow_always" },
    { id: "o_deny", label: "Deny", kind: "reject_once" },
  ],
};

function responder(overrides: Partial<Responder> = {}): Responder {
  return { personId: "usr_sam", mayAnswer: () => true, respond: vi.fn(async () => ({})), ...overrides };
}

describe("approvals in the transcript", () => {
  it("answers inline with the harness's own option and the request id", async () => {
    const r = responder();
    render(<ApprovalCard item={approval} responder={r} />);
    expect(screen.getByText("rm -rf build")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Allow once" }));
    expect(r.respond).toHaveBeenCalledWith({ requestId: "ap1", optionId: "o_allow" });
  });

  it("shows only the options the harness offered (no always for a harness that has none)", () => {
    render(
      <ApprovalCard
        item={{ ...approval, options: approval.options.filter((o) => o.kind !== "allow_always") }}
        responder={responder()}
      />,
    );
    expect(screen.queryByRole("button", { name: /for this job/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Deny" })).toBeInTheDocument();
  });

  it("says why there are no buttons when the person may not answer", () => {
    render(<ApprovalCard item={approval} responder={responder({ mayAnswer: () => false })} />);
    expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
    expect(screen.getByText(/Waiting for the job.s owner to answer/)).toBeInTheDocument();
  });

  it("keeps an approval for one person from everyone else", () => {
    render(
      <ApprovalCard
        item={{ ...approval, forPerson: { type: "person", id: "usr_priya" } }}
        responder={responder({ mayAnswer: (p) => p?.id === "usr_sam" })}
      />,
    );
    expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
    expect(screen.getByText(/only they can answer/)).toBeInTheDocument();
  });

  it("turns into a quiet line once resolved", () => {
    render(
      <ApprovalCard
        item={{ ...approval, resolved: { optionId: "o_allow", by: { type: "person", id: "usr_sam" } } }}
        responder={responder()}
      />,
    );
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.getByText(/Allow once by you/)).toBeInTheDocument();
  });

  it("shows a failed answer in words and keeps the buttons", async () => {
    const r = responder({
      respond: vi.fn(async () => Promise.reject(new Error("Someone else already answered."))),
    });
    render(<ApprovalCard item={approval} responder={r} />);
    await userEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Someone else already answered.");
    expect(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();
  });

  it("answers a question with a choice or with text", async () => {
    const r = responder();
    const q: Extract<Item, { type: "question" }> = {
      type: "question",
      key: "q:q1",
      questionId: "q1",
      text: "Which folder?",
      choices: ["reports", "drafts"],
      allowFreeText: true,
    };
    render(<QuestionCard item={q} responder={r} />);
    await userEvent.click(screen.getByRole("button", { name: "drafts" }));
    expect(r.respond).toHaveBeenCalledWith({ requestId: "q1", answer: "drafts" });
    await userEvent.type(screen.getByLabelText("Your answer"), "archive");
    await userEvent.click(screen.getByRole("button", { name: "Answer" }));
    expect(r.respond).toHaveBeenLastCalledWith({ requestId: "q1", answer: "archive" });
  });

  it("says a question was set aside when the person replied in the chat instead", () => {
    const q: Extract<Item, { type: "question" }> = {
      type: "question",
      key: "q:q1",
      questionId: "q1",
      text: "Which folder?",
      allowFreeText: true,
      resolved: { answer: "", by: { type: "person", id: "usr_sam" }, declined: true },
    };
    const { rerender } = render(<QuestionCard item={q} responder={responder()} />);
    expect(screen.getByText("Which folder? You replied in the chat instead.")).toBeInTheDocument();
    rerender(<QuestionCard item={q} responder={responder({ personId: "usr_priya" })} />);
    expect(screen.getByText("Which folder? A teammate replied in the chat instead.")).toBeInTheDocument();
  });
});

describe("answers from the person's Director", () => {
  const director = { jobId: "job_director", reason: "It only reads the build folder." };

  it("names Director and its reason on an approval", () => {
    render(
      <ApprovalCard
        item={{
          ...approval,
          resolved: { optionId: "o_allow", by: { type: "person", id: "usr_sam" }, director },
        }}
        responder={responder()}
      />,
    );
    expect(
      screen.getByText("Run a command: Allow once by Director. It only reads the build folder."),
    ).toBeInTheDocument();
  });

  it("names Director and its reason on a question", () => {
    const q: Extract<Item, { type: "question" }> = {
      type: "question",
      key: "q:q1",
      questionId: "q1",
      text: "Which folder?",
      allowFreeText: true,
      resolved: { answer: "drafts", by: { type: "person", id: "usr_sam" }, director },
    };
    render(<QuestionCard item={q} responder={responder()} />);
    expect(
      screen.getByText("Which folder? Answered by Director: drafts. It only reads the build folder."),
    ).toBeInTheDocument();
  });
});
