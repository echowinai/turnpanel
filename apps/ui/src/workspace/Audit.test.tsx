import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { AuditPage, verifySummary } from "./Audit";

describe("the audit verify display", () => {
  it("says the whole log checks out, with counts", () => {
    expect(verifySummary({ ok: true, events: 1200, seals: 12, firstBreak: null })).toEqual({
      ok: true,
      title: "The log is intact",
      detail: expect.stringContaining("All 1200 events and 12 seals check out"),
    });
  });

  it("says where the first break is", () => {
    const r = verifySummary({
      ok: false,
      events: 50,
      seals: 1,
      firstBreak: { node: "studio-mac", seq: 31, problem: "the hash does not match the event before it" },
    });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("event 31 on node studio-mac");
    expect(r.detail).toContain("the hash does not match");
  });
});

describe("the audit page", () => {
  it("shows the result of Verify as an alert when the log is broken", async () => {
    renderPage(<AuditPage />, {
      tools: {
        "audit.query": () => ({ items: [], next: null }),
        "audit.verify": () => ({
          ok: false,
          events: 9,
          seals: 0,
          firstBreak: { node: "n1", seq: 4, problem: "a seal is missing" },
        }),
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Verify the log" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The log doesn't check out");
    expect(alert).toHaveTextContent("a seal is missing");
  });

  it("shows an intact log as a status", async () => {
    renderPage(<AuditPage />, {
      tools: {
        "audit.query": () => ({ items: [], next: null }),
        "audit.verify": () => ({ ok: true, events: 3, seals: 1, firstBreak: null }),
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Verify the log" }));
    expect(await screen.findByText("The log is intact")).toBeInTheDocument();
  });

  it("is closed to members", async () => {
    renderPage(<AuditPage />, { me: { id: "usr_m", role: "member" }, tools: {} });
    expect(await screen.findByText(/owner, admins and auditors/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Verify the log" })).not.toBeInTheDocument();
  });
});
