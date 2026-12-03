import type { Job, JobTask } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { backgroundWait, dueIn, formatWait, waitedFor, waitLabel } from "./background";

const task = (taskId: string, extra: Partial<JobTask> = {}): JobTask => ({
  taskId,
  kind: "shell",
  title: `Task ${taskId}`,
  status: "running",
  startedAt: "2026-11-03T10:00:00.000Z",
  ...extra,
});

const agent = (
  id: string,
  status: Job["status"],
  extra: Partial<Pick<Job, "origin">> = {},
): Pick<Job, "id" | "title" | "status" | "origin" | "createdAt"> => ({
  id,
  title: `Explore ${id}`,
  status,
  origin: { kind: "harness_subagent", callId: `toolu_${id}` },
  createdAt: "2026-11-03T09:59:00.000Z",
  ...extra,
});

describe("waiting in the background", () => {
  it("is what an idle job's harness still runs: running tasks and background agents, longest first", () => {
    const items = backgroundWait(
      { status: "idle" },
      [
        task("b1"),
        task("b2", { status: "done" }),
        task("w1", { kind: "wakeup", dueAt: "2026-11-03T10:10:00.000Z" }),
      ],
      [agent("a1", "running"), agent("a2", "idle"), agent("f1", "running", { origin: undefined })],
      { canStopTasks: true },
    );
    expect(items.map((i) => [i.id, i.kind, i.stoppable])).toEqual([
      ["a1", "agent", false],
      ["b1", "shell", true],
      ["w1", "wakeup", false],
    ]);
    expect(items[0]).toMatchObject({ jobId: "a1", callId: "toolu_a1" });
  });

  it("is nothing while a turn runs, while it needs a person, or once it has failed", () => {
    for (const status of ["running", "waiting", "starting", "failed", "interrupted", "queued"] as const)
      expect(backgroundWait({ status }, [task("b1")], [agent("a1", "running")])).toEqual([]);
  });

  it("says a job waiting for usage waits for usage, and lets it be stopped", () => {
    const items = backgroundWait(
      { status: "idle" },
      [task("usage-wait", { kind: "wakeup", title: "Waiting for usage", dueAt: "2026-11-03T15:00:30.000Z" })],
      [],
      { canStopTasks: true },
    );
    expect(waitLabel(items)).toBe("Waiting for usage");
    expect(items[0]?.stoppable).toBe(true);
  });

  it("offers Stop only where the harness can", () => {
    expect(backgroundWait({ status: "idle" }, [task("b1")])[0]?.stoppable).toBe(false);
  });

  it("says what it waits for in words", () => {
    const one = (t: JobTask) => backgroundWait({ status: "idle" }, [t]);
    expect(waitLabel(one(task("b1", { title: "npm test" })))).toBe("Waiting for npm test");
    expect(waitLabel(one(task("w", { kind: "wakeup" })))).toBe("Waiting for a scheduled wake-up");
    expect(waitLabel(backgroundWait({ status: "idle" }, [], [agent("a1", "running")]))).toBe(
      "Waiting for sub-agent Explore a1",
    );
    expect(waitLabel(backgroundWait({ status: "idle" }, [task("b1"), task("b2")]))).toBe(
      "Waiting for 2 commands",
    );
    expect(waitLabel(backgroundWait({ status: "idle" }, [task("b1")], [agent("a1", "running")]))).toBe(
      "Waiting for 2 background tasks",
    );
    expect(waitLabel([])).toBe("");
  });

  it("says how long only once the wait is long", () => {
    const items = backgroundWait({ status: "idle" }, [task("b1")]);
    const start = Date.parse("2026-11-03T10:00:00.000Z");
    expect(waitedFor(items, start + 10_000)).toBeNull();
    expect(waitedFor(items, start + 45_000)).toBe("45s");
    expect(waitedFor(items, start + 4 * 60_000)).toBe("4 min");
    expect(formatWait(65 * 60_000)).toBe("1 h 5 min");
    expect(formatWait(2 * 3_600_000)).toBe("2 h");
    expect(dueIn("2026-11-03T10:10:00.000Z", start)).toBe("in 10 min");
    expect(dueIn("2026-11-03T10:00:00.000Z", start)).toBe("due now");
  });
});
