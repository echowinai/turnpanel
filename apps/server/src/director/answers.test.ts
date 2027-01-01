import type { Job, Principal } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { type DirectorAnswerDeps, directorMayAnswer } from "./answers.js";

const PERSON = "usr_avery";
const SPACE = "spc_work";
const NOW = Date.parse("2026-12-11T10:00:00.000Z");
const principal: Principal = {
  caller: "director",
  personId: PERSON,
  spaces: "all",
  jobId: "job_director",
  directorSpaceId: "spc_director",
  origin: "internal",
};

const job = (id: string, over: Partial<Job> = {}): Job =>
  ({ id, spaceId: SPACE, title: id, ownerId: PERSON, status: "waiting", harness: "pi", ...over }) as Job;

function deps(over: {
  pending?: ReturnType<DirectorAnswerDeps["pending"]>;
  jobs?: Job[];
  wait?: number | null;
  viewing?: boolean;
}): DirectorAnswerDeps {
  const jobs = new Map((over.jobs ?? []).map((j) => [j.id, j]));
  return {
    pending: () =>
      "pending" in over
        ? over.pending
        : { kind: "approval", forPerson: null, createdAt: new Date(NOW - 60_000).toISOString(), data: {} },
    job: (_s, id) => jobs.get(id),
    answerAfterMinutes: () => (over.wait === undefined ? 10 : over.wait),
    viewing: () => over.viewing ?? false,
    clock: () => new Date(NOW),
  };
}

const ask = (d: DirectorAnswerDeps, j: Job, optionId?: string) =>
  directorMayAnswer(d, {
    principal,
    spaceId: SPACE,
    job: j,
    requestId: "apr_1",
    ...(optionId ? { optionId } : {}),
  });

describe("directorMayAnswer", () => {
  const started = job("job_started", { origin: { kind: "director", directorJobId: "job_director" } });
  const child = job("job_child", { parentJobId: "job_started" });
  const mine = job("job_mine");

  it("leaves desktop sharing to the owner when the delegation setting is unavailable", () => {
    expect(
      ask(
        deps({
          wait: 0,
          pending: {
            kind: "elicitation",
            createdAt: new Date(NOW - 60000).toISOString(),
            forPerson: null,
            data: { server: "desktop", mode: "form" },
          },
        }),
        started,
      ),
    ).toMatchObject({ allowed: false, code: "forbidden" });
  });
  it("answers delegated questions immediately and respects the owner's wait and presence elsewhere", () => {
    const pending = {
      kind: "question" as const,
      forPerson: null,
      createdAt: new Date(NOW - 60_000).toISOString(),
      data: { text: "Which format?" },
    };
    expect(ask(deps({ pending }), started).allowed).toBe(true);
    expect(ask(deps({ pending }), mine)).toMatchObject({ allowed: false, code: "conflict" });
    expect(ask(deps({ pending, wait: 0, viewing: true }), mine).allowed).toBe(false);
    expect(ask(deps({ pending, wait: 0 }), mine).allowed).toBe(true);
  });

  it("cannot approve its own terminal command, host approval, or question even after the waiting period", () => {
    const dTerminal = deps({
      wait: 0,
      pending: {
        kind: "elicitation",
        createdAt: new Date(NOW - 60000).toISOString(),
        forPerson: null,
        data: { server: "terminal", mode: "form" },
      },
    });
    expect(ask(dTerminal, job("job_director"))).toMatchObject({ allowed: false, code: "forbidden" });
    const dApproval = deps({
      wait: 0,
      pending: {
        kind: "approval",
        createdAt: new Date(NOW - 60000).toISOString(),
        forPerson: null,
        data: {},
      },
    });
    expect(ask(dApproval, job("job_director"))).toMatchObject({ allowed: false, code: "forbidden" });
    expect(
      directorMayAnswer(dApproval, {
        principal,
        spaceId: "spc_director",
        job: job("job_other_in_director_space", { spaceId: "spc_director" }),
        requestId: "apr_2",
      }),
    ).toMatchObject({ allowed: false, code: "forbidden" });
  });

  it("judges a one-time client command by its pending request and keeps person-addressed requests private", () => {
    const request = {
      kind: "approval" as const,
      createdAt: new Date(NOW).toISOString(),
      forPerson: null,
      data: {
        action: "command",
        command: "fictional-client reports list",
        options: [{ id: "once", kind: "allow_once" }],
      },
    };
    expect(ask(deps({ pending: request }), started, "once").allowed).toBe(true);
    expect(ask(deps({ pending: { ...request, forPerson: PERSON } }), started, "once").allowed).toBe(false);
  });

  it("answers at once on jobs it started and the jobs under them", () => {
    const d = deps({ jobs: [started, child] });
    expect(ask(d, started)).toEqual({ allowed: true, startedByDirector: true });
    expect(ask(d, child)).toEqual({ allowed: true, startedByDirector: true });
  });

  it("waits on the person's other jobs, saying how long", () => {
    const d = deps({ jobs: [mine] });
    const decision = ask(d, mine);
    expect(decision).toMatchObject({ allowed: false, code: "conflict" });
    expect(decision.allowed ? "" : decision.message).toContain("9 minutes");
  });

  it("answers the person's other jobs after the wait, unless they have the job open", () => {
    const old = {
      kind: "approval" as const,
      forPerson: null,
      createdAt: new Date(NOW - 11 * 60_000).toISOString(),
      data: {},
    };
    expect(ask(deps({ jobs: [mine], pending: old }), mine)).toEqual({
      allowed: true,
      startedByDirector: false,
    });
    expect(ask(deps({ jobs: [mine], pending: old, viewing: true }), mine)).toMatchObject({
      allowed: false,
      code: "conflict",
    });
  });

  it("never answers the person's other jobs when that is turned off", () => {
    expect(ask(deps({ jobs: [mine], wait: null }), mine)).toMatchObject({
      allowed: false,
      code: "forbidden",
    });
    expect(ask(deps({ jobs: [started], wait: null }), started)).toMatchObject({ allowed: true });
  });

  it("never answers what is the person's alone, even on jobs it started", () => {
    const d = (pending: ReturnType<DirectorAnswerDeps["pending"]>) => deps({ jobs: [started], pending });
    const at = new Date(NOW).toISOString();
    expect(ask(d({ kind: "approval", forPerson: PERSON, createdAt: at, data: {} }), started)).toMatchObject({
      allowed: false,
      code: "forbidden",
    });
    expect(
      ask(d({ kind: "elicitation", forPerson: null, createdAt: at, data: { mode: "url" } }), started),
    ).toMatchObject({ allowed: false, code: "forbidden" });
    expect(
      ask(
        d({ kind: "approval", forPerson: null, createdAt: at, data: { plan: true } }),
        started,
        "bypassPermissions",
      ),
    ).toMatchObject({ allowed: false, code: "forbidden" });
    expect(
      ask(
        d({ kind: "approval", forPerson: null, createdAt: at, data: { plan: true } }),
        started,
        "acceptEdits",
      ),
    ).toMatchObject({ allowed: true });
  });

  it("preserves routine choices and leaves failed delegated reads and persistent permissions for a person", () => {
    const options = [
      { id: "yes", kind: "allow_once" },
      { id: "remember", kind: "allow_always" },
    ];
    const pending = {
      kind: "approval" as const,
      forPerson: null,
      createdAt: new Date(NOW).toISOString(),
      data: { options },
    };
    const normal = deps({ jobs: [started, child], pending });
    expect(ask(normal, child, "yes").allowed).toBe(true);
    expect(ask(normal, child, "remember").allowed).toBe(false);
    expect(ask(normal, child, "missing").allowed).toBe(false);
    expect(
      ask(
        deps({ jobs: [started, child], pending: { ...pending, data: { options, delegatedRead: true } } }),
        child,
        "yes",
      ).allowed,
    ).toBe(false);
  });

  it("leaves a request that is no longer open to the job service", () => {
    expect(ask(deps({ jobs: [mine], pending: undefined }), mine)).toMatchObject({ allowed: true });
  });
});
