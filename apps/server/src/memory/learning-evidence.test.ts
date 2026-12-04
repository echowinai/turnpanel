import type { JobEvent } from "@turnpanel/api";
import { expect, it } from "vitest";
import { learningEvidence } from "./learning-evidence.js";

const events = (...drafts: unknown[]) => drafts as JobEvent[];

it("skips ordinary conversation and direct memory requests", () => {
  expect(
    learningEvidence(
      events(
        { kind: "message.user", data: { text: "Please summarize the latest release." } },
        { kind: "message.assistant", data: { text: "It was released on Tuesday." } },
      ),
    ),
  ).toEqual([]);
  expect(
    learningEvidence(
      events({ kind: "message.user", data: { text: "Remember this: from now on, use the west entrance." } }),
    ),
  ).toEqual([]);
});

it("captures a correction and a shared skill revision without sending raw tool inputs", () => {
  const raised = learningEvidence(
    events(
      { kind: "message.user", data: { text: "Correction: the release script needs the smoke flag." } },
      {
        kind: "tool.started",
        data: { name: "mcp__turnpanel__skills_use", callId: "lookup", input: { skill: "release" } },
      },
      {
        kind: "tool.ended",
        data: { callId: "lookup", status: "ok", result: { structuredContent: { revision: 7 } } },
      },
      {
        kind: "tool.started",
        data: { callId: "first", category: "execute", name: "bash", input: "raw fixture command" },
      },
      { kind: "tool.ended", data: { callId: "first", status: "error" } },
      { kind: "tool.started", data: { callId: "second", category: "execute", name: "bash" } },
      { kind: "tool.ended", data: { callId: "second", status: "ok" } },
      { kind: "message.assistant", data: { text: "Verified the smoke check passed." } },
    ),
  );
  expect(raised).toEqual([
    "User correction: Correction: the release script needs the smoke flag.\nShared skills used: release revision 7",
    "Recovered tool failure: Verified the smoke check passed.",
  ]);
  expect(raised.join()).not.toContain("raw fixture command");
});
