import { type OutcomeSummary, type Principal, type SystemNote, TOOLS } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { directorOf, FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { OutcomeStore } from "./outcomes.js";
import { registerOutcomeTools } from "./outcomes-tools.js";
import { DirectorWaker } from "./waker.js";

const PERSON = "usr_sam";
const DIR_SPACE = "spc_director";
const MKTG_SPACE = "spc_marketing";

function setupOutcomes() {
  let nowMs = Date.parse("2026-12-14T12:00:00.000Z");
  const db = Database.openMemory("space");
  const store = new OutcomeStore(db, () => new Date(nowMs));
  const facts = new FakeFacts()
    .person(PERSON, "admin")
    .director(DIR_SPACE, PERSON)
    .space(MKTG_SPACE)
    .member(PERSON, MKTG_SPACE, "admin");
  const audit = new MemoryAudit();
  const registry = new ToolRegistry(new Broker(facts), audit, TOOLS);
  const confirmedCalls: { tool: string; summary: string }[] = [];
  registry.onDirectorConfirm({
    confirm: ({ tool, summary }) => {
      confirmedCalls.push({ tool: tool.name, summary });
      return "apr_confirm_1";
    },
  });
  const changed: string[] = [];
  const woken: { personId: string; outcome: OutcomeSummary }[] = [];
  registerOutcomeTools(registry, {
    storeFor: (personId) => (personId === PERSON ? store : undefined),
    changed: (personId) => changed.push(personId),
    wakeOutcomeCheck: (personId, outcome) => {
      woken.push({ personId, outcome });
      return true;
    },
    clock: () => nowMs,
  });
  return {
    db,
    store,
    registry,
    audit,
    changed,
    woken,
    confirmedCalls,
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
    nowMs: () => nowMs,
  };
}

describe("OutcomeStore & outcomes.* tools", () => {
  it("creates an outcome with baseline, runs cycles, tracks stalled cycles and auto-achieves on target", async () => {
    const t = setupOutcomes();
    const user = session(PERSON);
    const director = directorOf(PERSON, DIR_SPACE);

    // Director creating an outcome requires confirmation from the person.
    await expect(
      t.registry.call({
        principal: director,
        tool: "outcomes.create",
        input: {
          title: "Grow social following by 20 users",
          description: "Increase followers from 140 to 160 via technical demo clips.",
          spaceIds: [MKTG_SPACE],
          metricName: "Followers",
          metricUnit: "users",
          direction: "increase",
          baselineValue: 140,
          targetValue: 160,
          measureMode: "job",
          measureSpec: "Check social profile follower count daily",
          boundaries: "No paid ads; approve public posts before publishing.",
          maxStalledCycles: 2,
        },
      }),
    ).rejects.toMatchObject({ code: "confirmation_pending" });
    expect(t.confirmedCalls.map((c) => c.tool)).toEqual(["outcomes.create"]);

    // Once approved (or created by the person), the outcome starts active with baseline recorded.
    const created = (await t.registry.call({
      principal: user,
      tool: "outcomes.create",
      input: {
        title: "Grow social following by 20 users",
        description: "Increase followers from 140 to 160 via technical demo clips.",
        spaceIds: [MKTG_SPACE],
        metricName: "Followers",
        metricUnit: "users",
        direction: "increase",
        baselineValue: 140,
        targetValue: 160,
        measureMode: "job",
        measureSpec: "Check social profile follower count daily",
        boundaries: "No paid ads; approve public posts before publishing.",
        maxStalledCycles: 2,
      },
    })) as { outcome: OutcomeSummary & { measurements: unknown[]; cycles: unknown[] } };

    expect(created.outcome).toMatchObject({
      status: "active",
      baselineValue: 140,
      currentValue: 140,
      targetValue: 160,
      autonomy: "propose_each_cycle",
    });
    expect(created.outcome.measurements).toHaveLength(1);

    // Director proposes Cycle 1, then links a job once approved.
    const c1 = (await t.registry.call({
      principal: director,
      tool: "outcomes.cycle.create",
      input: {
        outcomeId: created.outcome.id,
        hypothesis: "Short 30s workflow demo clips convert better than text threads.",
        plan: "Draft 3 scripts in Marketing space and review with Sam before posting.",
        spaceId: MKTG_SPACE,
      },
    })) as { cycle: { id: string; cycleNumber: number; status: string } };
    expect(c1.cycle).toMatchObject({ cycleNumber: 1, status: "proposed" });

    await t.registry.call({
      principal: director,
      tool: "outcomes.cycle.update",
      input: {
        outcomeId: created.outcome.id,
        cycleId: c1.cycle.id,
        status: "active",
        jobIds: ["job_demo_1"],
      },
    });

    // Two non-improving readings while a cycle is active auto-pause the outcome (maxStalledCycles: 2).
    const flat1 = (await t.registry.call({
      principal: director,
      tool: "outcomes.measure",
      input: { outcomeId: created.outcome.id, value: 140, sourceKind: "job", note: "Day 1 check" },
    })) as { autoPaused: boolean; outcome: OutcomeSummary };
    expect(flat1.autoPaused).toBe(false);
    expect(flat1.outcome.stalledCycles).toBe(1);

    const flat2 = (await t.registry.call({
      principal: director,
      tool: "outcomes.measure",
      input: { outcomeId: created.outcome.id, value: 139, sourceKind: "job", note: "Day 2 check" },
    })) as { autoPaused: boolean; outcome: OutcomeSummary };
    expect(flat2.autoPaused).toBe(true);
    expect(flat2.outcome.status).toBe("paused");

    // Resuming resets stalledCycles, and an automation run pushing 162 achieves the goal and wakes Director.
    await t.registry.call({
      principal: user,
      tool: "outcomes.update",
      input: { outcomeId: created.outcome.id, status: "active" },
    });
    const runPrincipal: Principal = {
      caller: "run",
      personId: PERSON,
      spaces: [MKTG_SPACE],
      runId: "run_metrics_1",
      origin: "internal",
    };
    const hit = (await t.registry.call({
      principal: runPrincipal,
      tool: "outcomes.measure",
      input: {
        outcomeId: created.outcome.id,
        value: 162,
        sourceKind: "automation",
        sourceRef: "aut_daily_metrics",
        note: "Demo clip #2 went viral",
      },
    })) as { achieved: boolean; outcome: OutcomeSummary };
    expect(hit.achieved).toBe(true);
    expect(hit.outcome.status).toBe("achieved");
    expect(hit.outcome.nextCheckAt).toBeNull();
    expect(t.woken).toHaveLength(1);
    expect(t.woken[0]?.outcome.id).toBe(created.outcome.id);

    // Close cycle with learnings.
    const closed = (await t.registry.call({
      principal: director,
      tool: "outcomes.cycle.update",
      input: {
        outcomeId: created.outcome.id,
        cycleId: c1.cycle.id,
        status: "kept",
        learnings: "Short concrete workflow clips drove +22 followers.",
      },
    })) as { cycle: { status: string; afterValue: number; completedAt: string | null } };
    expect(closed.cycle).toMatchObject({ status: "kept", afterValue: 162 });
    expect(closed.cycle.completedAt).toBeTruthy();
  });

  it("wakes Director via DirectorWaker when an active outcome check is due, and advances nextCheckAt", () => {
    const t = setupOutcomes();
    const outcome = t.store.create({
      title: "Cut CI build time to 3 min",
      description: "Optimize build cache and test sharding.",
      spaceIds: [MKTG_SPACE],
      metricName: "CI duration",
      metricUnit: "min",
      direction: "decrease",
      baselineValue: 8,
      targetValue: 3,
      measureMode: "manual",
      measureSpec: "Ask Sam for median CI time",
      checkIntervalMinutes: 60,
      boundaries: "Do not skip required tests.",
      autonomy: "propose_each_cycle",
      maxStalledCycles: 3,
    });

    const delivered: SystemNote[] = [];
    let waitingOnPerson = false;
    const waker = new DirectorWaker({
      hub: { tap: () => () => {} },
      notifications: { observe: () => () => {} },
      director: {
        active: () => ({ spaceId: DIR_SPACE, jobId: "job_dir", heartbeatMinutes: null }),
        enabledPeople: () => [PERSON],
      },
      job: () => undefined,
      personMessageWaiting: () => waitingOnPerson,
      deliver: (_spaceId, _jobId, note) => delivered.push(note),
      liveWork: () => false,
      claimDueOutcomes: (personId, now) => (personId === PERSON ? t.store.claimDue(now) : []),
      clock: t.nowMs,
    });

    // Not due yet.
    waker.tick();
    expect(delivered).toHaveLength(0);

    // Advance 61 minutes while a person message is waiting -> defers cleanly.
    t.advanceMs(61 * 60_000);
    waitingOnPerson = true;
    waker.tick();
    expect(delivered).toHaveLength(0);

    // Person message finishes -> fires exactly once and advances nextCheckAt.
    waitingOnPerson = false;
    waker.tick();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.kind).toBe("director.outcome_check");
    expect(delivered[0]?.agentText).toContain(outcome.title);
    expect(delivered[0]?.agentText).toContain("Measurement mode: manual");

    // Next immediate tick does NOT re-fire.
    waker.tick();
    expect(delivered).toHaveLength(1);
  });
});
