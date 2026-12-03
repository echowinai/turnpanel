import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ApprovalCard } from "./Approvals";
import type { Item } from "./transcript";

const responder = { personId: "usr_sam", mayAnswer: () => true, respond: vi.fn() };
const option = { id: "allow", label: "Allow once", kind: "allow_once" as const };

describe("permission wording across tool protocols", () => {
  it.each([
    ["Allow mcp.turnpanel.files_read?", "Allow reading a file using TurnPanel"],
    ["Use mcp.github.create_issue", "Allow create issue using Github"],
    ["Allow int_stripe_stripe_api_read", "Allow stripe api read using Stripe"],
  ])("keeps pending, resolved and automatic receipts out of the running tense: %s", (title, expected) => {
    const item: Extract<Item, { type: "approval" }> = {
      type: "approval",
      key: "a",
      approvalId: "a",
      title,
      detail: "",
      options: [option],
    };
    const view = render(<ApprovalCard item={item} responder={responder} />);
    expect(screen.getByRole("heading", { name: expected })).toBeInTheDocument();
    view.rerender(
      <ApprovalCard
        item={{ ...item, resolved: { optionId: "allow", by: { type: "person", id: "usr_sam" } } }}
        responder={responder}
      />,
    );
    expect(screen.getByText(`${expected}: Allow once by you.`)).toBeInTheDocument();
    view.rerender(
      <ApprovalCard
        item={{ ...item, resolved: { optionId: "allow", by: { type: "person", id: "usr_sam" }, auto: true } }}
        responder={responder}
      />,
    );
    expect(screen.getByText(`${expected}: auto-allowed by the job's permission mode.`)).toBeInTheDocument();
    expect(view.container.textContent).not.toContain("…");
  });
});
