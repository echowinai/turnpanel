import { describe, expect, it } from "vitest";
import { GuestLauncher } from "./guest-launcher.js";
import { GuestUsers } from "./guest-users.js";
import type { GuestAgentClient, ProcessInfo } from "./types.js";

const proc = (procId: string, jobId?: string): ProcessInfo =>
  ({
    procId,
    stream: 1,
    user: "m-sam",
    pid: 100,
    pty: false,
    startedAt: "2026-11-01T12:00:00Z",
    ...(jobId ? { jobId } : {}),
  }) as ProcessInfo;

describe("ending what a previous server left running for a job", () => {
  it("asks the job's processes to stop, kills one that won't, and leaves other jobs' alone", async () => {
    const running = new Map([
      ["p1", proc("p1", "job_a")],
      ["p2", proc("p2", "job_a")],
      ["p3", proc("p3", "job_b")],
      ["p4", proc("p4")],
      ["p5", { ...proc("p5", "job_a"), label: "terminal" }],
    ]);
    const signals: string[] = [];
    const agent = {
      listProcesses: async () => [...running.values()],
      signal: async (procId: string, signal: string) => {
        signals.push(`${procId} ${signal}`);
        // p2 ignores SIGTERM, as a harness stuck in a call may.
        if (signal === "SIGKILL" || procId !== "p2") running.delete(procId);
      },
    } as unknown as GuestAgentClient;
    await new GuestLauncher(
      () => agent,
      new GuestUsers(() => ({ uid: 2001, displayName: "Sam" })).forSpace("spc_a"),
    ).endJobProcesses("job_a");
    expect(signals).toEqual(["p1 SIGTERM", "p2 SIGTERM", "p5 SIGTERM", "p2 SIGKILL"]);
    expect([...running.keys()]).toEqual(["p3", "p4"]);
  }, 10_000);

  it("throws while the space can't be reached, so the caller tries again", async () => {
    const launcher = new GuestLauncher(
      () => {
        throw new Error("The space spc_a is not set up on this runtime. Call ensure first.");
      },
      new GuestUsers(() => ({ uid: 2001, displayName: "Sam" })).forSpace("spc_a"),
    );
    await expect(launcher.endJobProcesses("job_a")).rejects.toThrow(/not set up/);
  });
});

describe("linking a harness's skills folder in a VM", () => {
  async function* chunks(...texts: string[]): AsyncIterable<Uint8Array> {
    for (const t of texts) yield new TextEncoder().encode(t);
  }
  const launcherWith = (result: { out: string; err?: string; code: number }) => {
    const started: { user: string; argv: string[] }[] = [];
    const agent = {
      ensureUser: async () => {},
      onConnection: () => {},
      startProcess: async (opts: { user: string; argv: string[] }) => {
        started.push(opts);
        return {
          procId: "p1",
          output: chunks(result.out),
          errors: chunks(result.err ?? ""),
          exited: Promise.resolve({ code: result.code, signal: null }),
        };
      },
    } as unknown as GuestAgentClient;
    return {
      started,
      launcher: new GuestLauncher(
        () => agent,
        new GuestUsers(() => ({ uid: 2001, displayName: "Sam" })).forSpace("spc_a"),
      ),
    };
  };
  const link = {
    user: "m-sam",
    target: "/space/skills",
    link: "/home/m-sam/.claude/skills",
  };

  it("runs the link script as the user with the folders as arguments, never in the script", async () => {
    const { started, launcher } = launcherWith({ out: "release-notes\nweekly-report\n", code: 0 });
    expect(await launcher.linkSkills(link)).toEqual(["release-notes", "weekly-report"]);
    expect(started[0]?.user).toBe("m-sam");
    expect(started[0]?.argv.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(started[0]?.argv.slice(3)).toEqual(["sh", "/space/skills", "/home/m-sam/.claude/skills"]);
  });

  it("throws with what the script said when it fails", async () => {
    const { launcher } = launcherWith({ out: "", err: "ln: Permission denied\n", code: 1 });
    await expect(launcher.linkSkills(link)).rejects.toThrow(/Permission denied/);
  });
});

describe("writing a file removed with its job in a VM", () => {
  // The guest agent's fs.writeSecret makes no folders, like the real one: a missing folder is not_found.
  const launcherWith = (existing: string[]) => {
    const folders = new Set(["/", ...existing]);
    const written: { user: string; path: string; jobId: string }[] = [];
    const made: string[] = [];
    const fail = (code: string) => Object.assign(new Error(code), { code });
    const agent = {
      ensureUser: async () => {},
      onConnection: () => {},
      fs: {
        mkdir: async (_user: string, path: string) => {
          if (path === "/home") throw fail("forbidden");
          if (folders.has(path)) throw fail("invalid_input");
          folders.add(path);
          made.push(path);
        },
        writeSecret: async (input: { user: string; path: string; removeWith: { jobId: string } }) => {
          if (!folders.has(input.path.slice(0, input.path.lastIndexOf("/")))) throw fail("not_found");
          written.push({ user: input.user, path: input.path, jobId: input.removeWith.jobId });
        },
      },
    } as unknown as GuestAgentClient;
    return {
      written,
      made,
      launcher: new GuestLauncher(
        () => agent,
        new GuestUsers(() => ({ uid: 2001, displayName: "Sam" })).forSpace("spc_a"),
      ),
    };
  };
  const file = {
    user: "m-sam",
    path: "/tmp/turnpanel-job_a/github-bin/gh",
    bytes: new Uint8Array([35, 33]),
    mode: 0o700,
    removeWithJob: "job_a",
  };

  it("makes the job's missing folders first, so a job's first start doesn't fail", async () => {
    const { written, made, launcher } = launcherWith(["/home/m-sam"]);
    const path = "/home/m-sam/.turnpanel/runtime/job_a/github-bin/gh";
    await launcher.writeFile({ ...file, path });
    expect(made).toEqual([
      "/home/m-sam/.turnpanel",
      "/home/m-sam/.turnpanel/runtime",
      "/home/m-sam/.turnpanel/runtime/job_a",
      "/home/m-sam/.turnpanel/runtime/job_a/github-bin",
    ]);
    expect(written).toEqual([{ user: "m-sam", path, jobId: "job_a" }]);
  });

  it("makes no folders when they are there already", async () => {
    const { written, made, launcher } = launcherWith([
      "/tmp",
      "/tmp/turnpanel-job_a",
      "/tmp/turnpanel-job_a/github-bin",
    ]);
    await launcher.writeFile(file);
    expect(made).toEqual([]);
    expect(written).toHaveLength(1);
  });
});
