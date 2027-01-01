import {
  ApiError,
  DIRECTOR_QUIET_MARKER,
  newId,
  type OutcomeSummary,
  outcomeTools,
  type Principal,
  type SystemNote,
} from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { OutcomeStore } from "./outcomes.js";

function personOf(p: Principal): string {
  if (!p.personId) throw new ApiError("unauthenticated", "Sign in first.");
  return p.personId;
}

/** Builds the `director.outcome_check` system note sent by DirectorWaker or `outcomes.checkNow`. */
export function outcomeCheckNote(outcomes: readonly OutcomeSummary[], nowMs = Date.now()): SystemNote {
  const names = outcomes.slice(0, 2).map((o) => o.title);
  const summary =
    outcomes.length === 1
      ? `Outcome check: ${names[0]}`
      : `Outcome check: ${names.join(" · ")}${outcomes.length > 2 ? ` · +${outcomes.length - 2} more` : ""}`;

  const blocks = outcomes.map((o) => {
    const deadlinePassed = o.deadlineAt ? Date.parse(o.deadlineAt) <= nowMs : false;
    const cycleLine = o.latestCycle
      ? `Latest cycle #${o.latestCycle.cycleNumber} (${o.latestCycle.status}): "${o.latestCycle.hypothesis}"${o.latestCycle.jobIds.length ? ` [jobs: ${o.latestCycle.jobIds.join(", ")}]` : ""}`
      : "No experiment cycles started yet.";
    const autonomyRule =
      o.autonomy === "propose_each_cycle"
        ? "Autonomy: propose_each_cycle (measure and ideate now, save a proposed cycle with outcomes.cycle.create, and ask your person for approval in chat before starting new jobs)."
        : "Autonomy: bounded_auto (measure, evaluate, and if still below target within boundaries and budget, start the next cycle and link its jobs directly).";
    const measureHint =
      o.measureMode === "manual"
        ? `Measurement mode: manual (${o.measureSpec}). Ask your person concisely for the latest ${o.metricName} number and any context, and wait for their reply before calling outcomes.measure.`
        : o.measureMode === "automation"
          ? `Measurement mode: automation (${o.measureSpec}). Check whether a fresh measurement was already logged; if missing or stale, inspect the configured automation.`
          : `Measurement mode: job (${o.measureSpec}). Measure via the configured tool or delegate a bounded measurement job in the allowed space, then log the verified reading with outcomes.measure.`;
    return [
      `- Outcome "${o.title}" (${o.id})`,
      `  Metric: ${o.metricName} (${o.direction}): baseline ${o.baselineValue} -> current ${o.currentValue} / target ${o.targetValue} ${o.metricUnit}`,
      `  Spaces: ${o.spaceIds.length ? o.spaceIds.join(", ") : "unspecified"}${o.deadlineAt ? ` | Deadline: ${o.deadlineAt}${deadlinePassed ? " (PASSED)" : ""}` : ""}${o.budgetUsd !== null ? ` | Budget cap: $${o.budgetUsd}` : ""}`,
      `  Stalled cycles: ${o.stalledCycles}/${o.maxStalledCycles}`,
      `  ${autonomyRule}`,
      `  Boundaries: ${o.boundaries}`,
      `  ${measureHint}`,
      `  ${cycleLine}`,
    ].join("\n");
  });

  const agentText = [
    "Scheduled outcome check-in. Follow the closed outcome loop for each outcome below:",
    "1. Measure current progress according to its measurement mode and record verified readings with outcomes.measure.",
    "2. Evaluate against the target, deadline and latest cycle hypothesis. Close completed cycles with learnings using outcomes.cycle.update (status kept or dropped).",
    "3. If the target is achieved, stalled (auto-paused), past deadline or needs a manual reading, tell your person clearly in chat.",
    "4. Otherwise, ideate the next concrete experiment with outcomes.cycle.create and follow the outcome's autonomy mode and boundaries. Never bypass approvals, confirm rules or boundaries.",
    "5. If your live Canvas tracks this outcome, refresh its phase, cycle learnings or next actions with a small canvas_patch (focus: false; skip if $live.outcomes.* already reflects everything).",
    `Reply in words whenever your person should see results, supply a manual reading, or approve a proposed experiment. If everything ran quietly inside bounded_auto with nothing needing your person yet, end with only ${DIRECTOR_QUIET_MARKER}.`,
    "",
    ...blocks,
  ].join("\n");

  return {
    noteId: newId("message"),
    kind: "director.outcome_check",
    summary,
    agentText,
  };
}

export interface OutcomeToolsDeps {
  /** Opens the OutcomeStore for the person's Director space, or undefined if they haven't set up Director yet. */
  storeFor(personId: string): OutcomeStore | undefined;
  /** Publishes `director.changed` on `director:<personId>`. */
  changed(personId: string): void;
  /** Delivers an immediate `director.outcome_check` system note to the person's running Director job. */
  wakeOutcomeCheck(personId: string, outcome: OutcomeSummary): boolean;
  clock?: () => number;
}

export function registerOutcomeTools(registry: ToolRegistry, deps: OutcomeToolsDeps): void {
  const nowMs = deps.clock ?? (() => Date.now());

  const requireStore = (personId: string): OutcomeStore => {
    const store = deps.storeFor(personId);
    if (!store) {
      throw new ApiError("conflict", "Turn on Director first before managing outcomes.");
    }
    return store;
  };

  registry.implement(outcomeTools.outcomesList, (input, ctx) => {
    const personId = personOf(ctx.principal);
    const store = deps.storeFor(personId);
    return { items: store ? store.list(input.includeArchived) : [] };
  });

  registry.implement(outcomeTools.outcomesGet, (input, ctx) => {
    const store = requireStore(personOf(ctx.principal));
    return { outcome: store.get(input.outcomeId) };
  });

  registry.implement(outcomeTools.outcomesCreate, (input, ctx) => {
    const personId = personOf(ctx.principal);
    const store = requireStore(personId);
    const outcome = store.create(input);
    ctx.audit({
      action: "outcome.created",
      outcome: "success",
      target: { type: "person", id: personId },
      details: {
        outcomeId: outcome.id,
        title: outcome.title,
        metricName: outcome.metricName,
        targetValue: outcome.targetValue,
        measureMode: outcome.measureMode,
        autonomy: outcome.autonomy,
      },
    });
    deps.changed(personId);
    return { outcome };
  });

  registry.implement(outcomeTools.outcomesUpdate, (input, ctx) => {
    const personId = personOf(ctx.principal);
    const store = requireStore(personId);
    const { outcomeId, ...patch } = input;
    const outcome = store.update(outcomeId, patch);
    ctx.audit({
      action: "outcome.updated",
      outcome: "success",
      target: { type: "person", id: personId },
      details: {
        outcomeId: outcome.id,
        status: outcome.status,
        autonomy: outcome.autonomy,
        measureMode: outcome.measureMode,
      },
    });
    deps.changed(personId);
    return { outcome };
  });

  registry.implement(outcomeTools.outcomesMeasure, (input, ctx) => {
    const personId = personOf(ctx.principal);
    const store = requireStore(personId);
    const result = store.measure(input.outcomeId, {
      value: input.value,
      sourceKind: input.sourceKind,
      sourceRef: input.sourceRef,
      note: input.note,
    });
    ctx.audit({
      action: "outcome.measured",
      outcome: "success",
      target: { type: "person", id: personId },
      details: {
        outcomeId: result.outcome.id,
        value: result.measurement.value,
        delta: result.measurement.delta,
        sourceKind: result.measurement.sourceKind,
        achieved: result.achieved,
        autoPaused: result.autoPaused,
      },
    });
    deps.changed(personId);
    // When an external job/automation/manual reading crosses the goal or triggers an auto-pause, wake Director so it can wrap up or report.
    if (ctx.principal.caller !== "director" && (result.achieved || result.autoPaused)) {
      deps.wakeOutcomeCheck(personId, result.outcome);
    }
    return result;
  });

  registry.implement(outcomeTools.outcomesCycleCreate, (input, ctx) => {
    const personId = personOf(ctx.principal);
    const store = requireStore(personId);
    const { outcomeId, ...rest } = input;
    const result = store.createCycle(outcomeId, rest);
    ctx.audit({
      action: "outcome.cycle_created",
      outcome: "success",
      target: { type: "person", id: personId },
      details: {
        outcomeId,
        cycleId: result.cycle.id,
        cycleNumber: result.cycle.cycleNumber,
        status: result.cycle.status,
      },
    });
    deps.changed(personId);
    return result;
  });

  registry.implement(outcomeTools.outcomesCycleUpdate, (input, ctx) => {
    const personId = personOf(ctx.principal);
    const store = requireStore(personId);
    const { outcomeId, cycleId, ...patch } = input;
    const result = store.updateCycle(outcomeId, cycleId, patch);
    ctx.audit({
      action: "outcome.cycle_updated",
      outcome: "success",
      target: { type: "person", id: personId },
      details: {
        outcomeId,
        cycleId: result.cycle.id,
        status: result.cycle.status,
      },
    });
    deps.changed(personId);
    return result;
  });

  registry.implement(outcomeTools.outcomesCheckNow, (input, ctx) => {
    const personId = personOf(ctx.principal);
    const store = requireStore(personId);
    const outcome = store.advanceCheck(input.outcomeId, nowMs());
    const woke = deps.wakeOutcomeCheck(personId, outcome);
    if (!woke) {
      throw new ApiError("conflict", "Turn on and resume Director before running an outcome check.");
    }
    deps.changed(personId);
    return { ok: true as const };
  });
}
