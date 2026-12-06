import type { Space } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { jobDebugLog } from "./debug-log";
import type { Snapshot } from "./transcript";

const space = {
  id: "spc_example",
  name: "Secret project",
  kind: "vm",
  sandbox: "isolated",
  status: "running",
  imageVersion: "2026.11.30",
  role: "owner",
} as unknown as Space;

const snapshot: Snapshot = {
  items: [
    { type: "user", key: "u1", messageId: "m1", text: "my private prompt" },
    {
      type: "tool",
      key: "t1",
      callId: "c1",
      name: "files.read",
      title: "Read /work/private-notes.md",
      category: "read",
      input: { path: "/work/private-notes.md" },
      locations: [],
      status: "error",
      startedAt: "2026-12-01T10:00:01.000Z",
      endedAt: "2026-12-01T10:00:02.000Z",
      output: "contents that must not leak",
    },
    {
      type: "error",
      key: "e1",
      error: { code: "rate_limited", message: "Usage limit reached", retryable: true },
    },
    {
      type: "turnEnd",
      key: "te1",
      outcome: "failed",
      error: { code: "harness_exit", message: "Exited 1", retryable: false },
    },
  ] as unknown as Snapshot["items"],
  turns: {
    turn_1: {
      startedAt: "2026-12-01T10:00:00.000Z",
      endedAt: "2026-12-01T10:01:00.000Z",
      outputTokens: 42,
      costUsd: null,
      outcome: "failed",
    },
  },
  feedback: {},
  status: "failed",
  archived: false,
  title: "Secret job title",
  harness: "claude-code",
  model: "claude-opus-5-5",
  modelOptions: { effort: "high" },
  permissionMode: "default",
  createdBy: null,
  ownerId: null,
  turnActive: false,
  queued: [],
  plan: null,
  suggestions: null,
  commands: null,
  tasks: {},
  usage: { inputTokens: 1000, outputTokens: 42, cachedInputTokens: 800, costUsd: 0.5 },
  context: { usedTokens: 50_000, windowTokens: 200_000, at: "2026-12-01T10:01:00.000Z" },
  lastInputUsage: null,
  modelLoading: null,
  lastSeq: 17,
  earlier: {
    turns: 3,
    workedMs: 1000,
    inputTokens: 500,
    outputTokens: 8,
    cachedInputTokens: 0,
    costUsd: 0.25,
  },
} as Snapshot;

const log = jobDebugLog({
  job: undefined,
  jobId: "job_example",
  space,
  snapshot,
  build: { version: "2.4.0", edition: "community", official: true },
  desktop: null,
  now: new Date("2026-12-05T00:00:00.000Z"),
  userAgent: "ExampleBrowser/1.0",
  path: "/spaces/spc_example/jobs/job_example",
});

describe("job debug log", () => {
  it("reports what ran, where and how it went", () => {
    expect(log).toContain("Version: 2.4.0");
    expect(log).toContain("Space id: spc_example");
    expect(log).toContain("Job id: job_example");
    expect(log).toContain("Harness: claude-code");
    expect(log).toContain("Model: claude-opus-5-5");
    expect(log).toContain('Model options: {"effort":"high"}');
    expect(log).toContain("Turns: 4");
    expect(log).toContain("Input tokens: 1500");
    expect(log).toContain("Cost (USD): 0.7500");
    expect(log).toContain(
      "- turn_1: 2026-12-01T10:00:00.000Z to 2026-12-01T10:01:00.000Z, failed, 42 output tokens",
    );
    expect(log).toContain("- error rate_limited (retryable): Usage limit reached");
    expect(log).toContain("- turn failed: harness_exit: Exited 1");
    expect(log).toContain("- tool files.read failed at 2026-12-01T10:00:02.000Z");
  });

  it("leaves out what was said and names", () => {
    for (const secret of [
      "my private prompt",
      "private-notes",
      "must not leak",
      "Secret project",
      "Secret job title",
    ]) {
      expect(log).not.toContain(secret);
    }
  });
});
