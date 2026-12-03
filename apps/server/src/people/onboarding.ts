import { ApiError, isWorkspaceAdmin, onboardingTools as t, type WorkspaceRole } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { Database } from "../storage/database.js";

/**
 * `onboarding.get` and `.set` over `onboarding_steps` (screens.md section 3): the organization's own record of which
 * setup pages an admin finished or skipped, so the wizard resumes where it was left, on any device. Each change is
 * audited as `onboarding.step` with the page and what was done, never anything typed on it, which is also what
 * telemetry counts for the completion funnel (TELEMETRY.md).
 */
export function registerOnboardingTools(
  registry: ToolRegistry,
  deps: { cluster: Database; workspaceRole(personId: string): WorkspaceRole | undefined; clock?: () => Date },
): void {
  const contact = (): t.OnboardingView["contact"] => {
    const owner = deps.cluster.get<{ name: string | null }>(
      `select u.name as name from people p join "user" u on u.id = p.user_id
       where p.role = 'owner' and p.removed_at is null limit 1`,
    );
    return owner ? { name: owner.name?.trim() || "the owner" } : null;
  };

  const view = (personId: string | undefined): t.OnboardingView => {
    const canSetUp = personId ? isWorkspaceAdmin(deps.workspaceRole(personId)) : false;
    const steps: t.OnboardingView["steps"] = {};
    if (canSetUp) {
      for (const row of deps.cluster.all<{ step: string; status: string }>(
        "select step, status from onboarding_steps",
      )) {
        const step = t.onboardingStep.safeParse(row.step);
        const status = t.onboardingMark.safeParse(row.status);
        if (step.success && status.success) steps[step.data] = status.data;
      }
    }
    const finished = deps.cluster.get<{ updated_at: string }>(
      "select updated_at from onboarding_steps where step = 'done' and status = 'done'",
    );
    return { steps, finishedAt: finished?.updated_at ?? null, canSetUp, contact: contact() };
  };

  registry.implement(t.onboardingGet, (_input, ctx) => {
    if (!ctx.principal.personId) throw new ApiError("unauthenticated", "Sign in first.");
    return view(ctx.principal.personId);
  });

  registry.implement(t.onboardingSet, (input, ctx) => {
    const me = ctx.principal.personId;
    if (!me) throw new ApiError("unauthenticated", "Sign in first.");
    const was = deps.cluster.get<{ status: string }>("select status from onboarding_steps where step = ?", [
      input.step,
    ])?.status;
    // Going back, or a reload that says the same thing again, records nothing new.
    if ((was ?? null) === input.status) return view(me);
    const at = (deps.clock ?? (() => new Date()))().toISOString();
    if (input.status === null) deps.cluster.run("delete from onboarding_steps where step = ?", [input.step]);
    else
      deps.cluster.run(
        `insert into onboarding_steps (step, status, person_id, updated_at) values (?, ?, ?, ?)
         on conflict (step) do update set status = excluded.status, person_id = excluded.person_id,
         updated_at = excluded.updated_at`,
        [input.step, input.status, me, at],
      );
    ctx.audit({
      action: "onboarding.step",
      outcome: "success",
      details: { step: input.step, status: input.status ?? "reopened" },
    });
    return view(me);
  });
}
