import { describe, expect, it } from "vitest";
import { FakeLauncher, type FakeProcess } from "../harnesses/fake-process.js";
import { jobCountingLauncher } from "./egress.js";

describe("the egress launcher wrapper", () => {
  it("passes reading and removing files through, so a sign-in a login wrote can be kept", async () => {
    const inner = new FakeLauncher();
    inner.files.set("/home/m-priya/.turnpanel-login/codex/.codex/auth.json", {
      text: "{}",
      mode: 0o600,
      user: "m-priya",
    });
    const wrapped = jobCountingLauncher(inner, () => {});
    expect(wrapped.readFile).toBeTypeOf("function");
    expect(wrapped.removeFile).toBeTypeOf("function");
    const bytes = await wrapped.readFile?.({
      user: "m-priya",
      path: "/home/m-priya/.turnpanel-login/codex/.codex/auth.json",
    });
    expect(Buffer.from(bytes ?? []).toString()).toBe("{}");
    await wrapped.removeFile?.({
      user: "m-priya",
      path: "/home/m-priya/.turnpanel-login/codex/.codex/auth.json",
    });
    expect(inner.files.size).toBe(0);
  });

  it("passes ending a job's processes through, and says when a job's last process ended", async () => {
    const ended: string[] = [];
    const inner = new FakeLauncher();
    const asked: string[] = [];
    const withEnd = Object.assign(inner, {
      endJobProcesses: async (jobId: string) => {
        asked.push(jobId);
      },
    });
    const wrapped = jobCountingLauncher(withEnd, (jobId) => ended.push(jobId));
    await wrapped.endJobProcesses?.("job_one");
    expect(asked).toEqual(["job_one"]);
    const start = () =>
      wrapped.start({
        user: "m-priya",
        argv: ["codex"],
        cwd: "/work",
        env: {},
        label: "codex",
        jobId: "job_two",
      });
    const a = (await start()) as FakeProcess;
    const b = (await start()) as FakeProcess;
    a.exit(0);
    await new Promise((r) => setTimeout(r, 0));
    expect(ended).toEqual([]);
    b.exit(0);
    await new Promise((r) => setTimeout(r, 0));
    expect(ended).toEqual(["job_two"]);
  });

  it("offers only what the launcher it wraps can do", () => {
    const inner = new FakeLauncher();
    const bare = { start: inner.start.bind(inner), writeFile: inner.writeFile.bind(inner) };
    const wrapped = jobCountingLauncher(bare, () => {});
    expect(wrapped.readFile).toBeUndefined();
    expect(wrapped.removeFile).toBeUndefined();
    expect(wrapped.endJobProcesses).toBeUndefined();
  });
});
