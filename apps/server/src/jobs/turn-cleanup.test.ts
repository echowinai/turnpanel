import type { JobCleanupItem } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobTab } from "../browser/service.js";
import type { JobTerminal } from "../terminal/service.js";
import { TurnCleanup, type TurnCleanupDeps } from "./turn-cleanup.js";

const SPACE = "spc_harbor";
const JOB = "job_report";

function terminal(id: string, over: Partial<JobTerminal> = {}): JobTerminal {
  return {
    terminalId: id,
    title: id,
    quietMs: 120_000,
    watched: false,
    personHas: false,
    waiting: false,
    ...over,
  };
}

function tab(id: string, over: Partial<JobTab> = {}): JobTab {
  return {
    tabId: id,
    title: `Page ${id}`,
    url: "https://example.org",
    watched: false,
    personHas: false,
    ...over,
  };
}

/** A job with terminals and tabs the test changes by hand, and a record of what the cleanup did. */
function setup(state: { terminals?: JobTerminal[]; tabs?: JobTab[]; listens?: boolean } = {}) {
  const world = {
    terminals: state.terminals ?? [],
    tabs: state.tabs ?? [],
    listens: state.listens ?? false,
    settled: true,
  };
  const stopped: { id: string; reason: string }[] = [];
  const closedTabs: string[] = [];
  const archivedTabs: string[] = [];
  const prompts: JobCleanupItem[][] = [];
  let open: { requestId: string; items: JobCleanupItem[] } | undefined;
  const withdrawn: number[] = [];
  const answers: { closedAny: boolean; personId: string }[] = [];
  const deps: TurnCleanupDeps = {
    settled: () => world.settled,
    terminals: () => world.terminals,
    stopTerminal: async (_s, _j, id, reason) => {
      const t = world.terminals.find((x) => x.terminalId === id);
      if (!t || t.personHas) return false;
      world.terminals = world.terminals.filter((x) => x !== t);
      stopped.push({ id, reason });
      return true;
    },
    tabs: () => world.tabs,
    closeTabs: async (_s, _j, ids) => {
      const closing = world.tabs.filter((t) => ids.includes(t.tabId) && !t.personHas).map((t) => t.tabId);
      world.tabs = world.tabs.filter((t) => !closing.includes(t.tabId));
      closedTabs.push(...closing);
      return closing;
    },
    closeAllTabs: async (_s, jobId) => {
      archivedTabs.push(jobId);
    },
    listens: async () => world.listens,
    ask: (_s, _j, items) => {
      prompts.push(items);
      open = { requestId: `request_${prompts.length}`, items };
      return open.requestId;
    },
    withdraw: () => {
      if (open) withdrawn.push(prompts.length);
      open = undefined;
    },
    asked: (_s, _j, requestId) => (open?.requestId === requestId ? open.items : undefined),
    answered: async (_s, _j, closedAny, personId) => {
      answers.push({ closedAny, personId });
      open = undefined;
    },
  };
  const cleanup = new TurnCleanup(deps);
  return {
    cleanup,
    world,
    stopped,
    closedTabs,
    archivedTabs,
    prompts,
    withdrawn,
    answers,
    get open() {
      return open;
    },
  };
}

/** Lets the quiet period pass and the check finish. */
async function pass(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("at the end of a turn", () => {
  it("stops an idle terminal and records why, without asking", async () => {
    const t = setup({ terminals: [terminal("term_idle")] });
    t.cleanup.turnEnded(SPACE, JOB);
    await pass(4_000);
    expect(t.stopped).toEqual([]);
    await pass(1_500);
    expect(t.stopped).toEqual([{ id: "term_idle", reason: "idle-after-turn" }]);
    expect(t.prompts).toEqual([]);
  });

  it("keeps a terminal whose job listens on a port and asks once instead", async () => {
    const t = setup({ terminals: [terminal("term_dev", { title: "npm run dev" })], listens: true });
    t.cleanup.turnEnded(SPACE, JOB);
    await pass(5_000);
    expect(t.stopped).toEqual([]);
    expect(t.prompts).toEqual([
      [{ id: "terminal:term_dev", kind: "terminal", title: "npm run dev", why: "port" }],
    ]);
  });

  it("asks about a terminal waiting for input or watched by someone, and about every open tab", async () => {
    const t = setup({
      terminals: [terminal("term_ask", { waiting: true }), terminal("term_seen", { watched: true })],
      tabs: [tab("t1"), tab("t2", { watched: true })],
    });
    t.cleanup.turnEnded(SPACE, JOB);
    await pass(5_000);
    expect(t.stopped).toEqual([]);
    expect(t.prompts[0]?.map((i) => [i.id, i.why])).toEqual([
      ["terminal:term_ask", "waiting"],
      ["terminal:term_seen", "watched"],
      ["tab:t1", "open"],
      ["tab:t2", "watched"],
    ]);
  });

  it("never closes or asks about a terminal or tab a person controls or a handoff waits on", async () => {
    const t = setup({
      terminals: [terminal("term_2fa", { personHas: true })],
      tabs: [tab("t_signin", { personHas: true })],
    });
    t.cleanup.turnEnded(SPACE, JOB);
    await pass(70_000);
    expect(t.stopped).toEqual([]);
    expect(t.prompts).toEqual([]);
  });

  it("waits for a terminal that only just finished, then stops it once it has been quiet for a minute", async () => {
    const t = setup({ terminals: [terminal("term_build", { quietMs: 2_000 })] });
    t.cleanup.turnEnded(SPACE, JOB);
    await pass(5_000);
    expect(t.stopped).toEqual([]);
    // Time passes without output.
    for (const x of t.world.terminals) x.quietMs = 60_000;
    await pass(58_000);
    expect(t.stopped).toEqual([{ id: "term_build", reason: "idle-after-turn" }]);
    expect(t.prompts).toEqual([]);
  });

  it("asks about a terminal still printing at the second look, as busy", async () => {
    const t = setup({ terminals: [terminal("term_watch", { quietMs: 1_000 })] });
    t.cleanup.turnEnded(SPACE, JOB);
    await pass(5_000 + 59_000);
    expect(t.stopped).toEqual([]);
    expect(t.prompts[0]?.map((i) => i.why)).toEqual(["busy"]);
  });

  it("does nothing when a new turn starts in the quiet period, and withdraws an open prompt when one starts", async () => {
    const t = setup({ terminals: [terminal("term_idle")], tabs: [tab("t1")] });
    t.cleanup.turnEnded(SPACE, JOB);
    await pass(2_000);
    t.cleanup.turnStarted(SPACE, JOB);
    await pass(120_000);
    expect(t.stopped).toEqual([]);
    expect(t.prompts).toEqual([]);

    t.cleanup.turnEnded(SPACE, JOB);
    await pass(5_000);
    expect(t.prompts).toHaveLength(1);
    t.cleanup.turnStarted(SPACE, JOB);
    expect(t.open).toBeUndefined();
    expect(t.withdrawn).toEqual([1]);
  });

  it("does nothing for a job that is running again or archived when the check comes", async () => {
    const t = setup({ terminals: [terminal("term_idle")] });
    t.cleanup.turnEnded(SPACE, JOB);
    t.world.settled = false;
    await pass(70_000);
    expect(t.stopped).toEqual([]);
  });

  it("replaces the prompt at the next turn end rather than stacking, and withdraws it once nothing is left", async () => {
    const t = setup({ tabs: [tab("t1"), tab("t2")] });
    t.cleanup.turnEnded(SPACE, JOB);
    await pass(5_000);
    t.world.tabs = [tab("t2")];
    t.cleanup.turnEnded(SPACE, JOB);
    await pass(5_000);
    expect(t.prompts.map((p) => p.map((i) => i.id))).toEqual([["tab:t1", "tab:t2"], ["tab:t2"]]);
    expect(t.open?.items.map((i) => i.id)).toEqual(["tab:t2"]);
    t.world.tabs = [];
    t.cleanup.turnEnded(SPACE, JOB);
    await pass(5_000);
    expect(t.open).toBeUndefined();
  });
});

describe("the person's answer", () => {
  it("Close all stops the terminals and closes the tabs", async () => {
    const t = setup({ terminals: [terminal("term_dev")], tabs: [tab("t1")], listens: true });
    t.cleanup.turnEnded(SPACE, JOB);
    await pass(5_000);
    const requestId = t.open?.requestId as string;
    const done = await t.cleanup.decide(SPACE, JOB, requestId, ["terminal:term_dev", "tab:t1"], "per_sam");
    expect(done).toEqual({ closed: ["terminal:term_dev", "tab:t1"], kept: [] });
    expect(t.stopped).toEqual([{ id: "term_dev", reason: "person" }]);
    expect(t.closedTabs).toEqual(["t1"]);
    expect(t.answers).toEqual([{ closedAny: true, personId: "per_sam" }]);
  });

  it("Keep open keeps those items out of later prompts and later auto-closing in this job", async () => {
    const t = setup({ terminals: [terminal("term_dev")], tabs: [tab("t1")], listens: true });
    t.cleanup.turnEnded(SPACE, JOB);
    await pass(5_000);
    const done = await t.cleanup.decide(SPACE, JOB, t.open?.requestId as string, [], "per_sam");
    expect(done.kept).toEqual(["terminal:term_dev", "tab:t1"]);
    expect(t.answers).toEqual([{ closedAny: false, personId: "per_sam" }]);

    // The server stops listening and the terminal goes idle: kept still means kept.
    t.world.listens = false;
    t.world.tabs.push(tab("t3"));
    t.cleanup.turnEnded(SPACE, JOB);
    await pass(5_000);
    expect(t.stopped).toEqual([]);
    expect(t.prompts.at(-1)?.map((i) => i.id)).toEqual(["tab:t3"]);
  });

  it("closes the checked items and keeps the rest", async () => {
    const t = setup({ tabs: [tab("t1"), tab("t2")] });
    t.cleanup.turnEnded(SPACE, JOB);
    await pass(5_000);
    const done = await t.cleanup.decide(SPACE, JOB, t.open?.requestId as string, ["tab:t2"], "per_sam");
    expect(done).toEqual({ closed: ["tab:t2"], kept: ["tab:t1"] });
  });

  it("refuses an answer to a prompt that is no longer open, or for items it didn't list", async () => {
    const t = setup({ tabs: [tab("t1")] });
    t.cleanup.turnEnded(SPACE, JOB);
    await pass(5_000);
    const requestId = t.open?.requestId as string;
    await expect(t.cleanup.decide(SPACE, JOB, requestId, ["tab:t9"], "per_sam")).rejects.toMatchObject({
      code: "invalid_input",
    });
    t.cleanup.turnStarted(SPACE, JOB);
    await expect(t.cleanup.decide(SPACE, JOB, requestId, [], "per_sam")).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

describe("following the hub", () => {
  it("checks at a turn end, cancels at a turn start, and closes the tabs of an archived or deleted job", async () => {
    const t = setup({ terminals: [terminal("term_idle")] });
    const turn = (kind: string) => ({ kind, spaceId: SPACE, jobId: JOB });
    t.cleanup.tap(`job:${JOB}`, turn("turn.ended"));
    await pass(1_000);
    t.cleanup.tap(`job:${JOB}`, turn("turn.started"));
    await pass(70_000);
    expect(t.stopped).toEqual([]);
    t.cleanup.tap(`job:${JOB}`, turn("turn.ended"));
    await pass(5_000);
    expect(t.stopped).toHaveLength(1);

    t.cleanup.tap(`job:${JOB}`, { kind: "job.archived", spaceId: SPACE, jobId: JOB });
    t.cleanup.tap(`space:${SPACE}:jobs`, {
      type: "job.updated",
      job: { id: "job_two", archivedAt: "2026-12-10" },
    });
    t.cleanup.tap(`space:${SPACE}:jobs`, { type: "job.deleted", jobId: "job_three" });
    t.cleanup.tap(`space:${SPACE}:jobs`, { type: "job.updated", job: { id: "job_four", archivedAt: null } });
    await pass(0);
    expect(t.archivedTabs).toEqual([JOB, "job_two", "job_three"]);
  });
});
