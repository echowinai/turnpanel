import { ApiError, automationTools, type Principal, type RequestSubject, stateTools } from "@turnpanel/api";
import { actorFor, type ToolRegistry } from "../registry/registry.js";
import type { AutomationService } from "./service.js";
import type { ProgramState } from "./state.js";

export interface AutomationToolsDeps {
  /** The automations of a space on this node. */
  space(spaceId: string): AutomationService;
  /** The requests module: a job's automation that needs someone's consent becomes a request on the job. */
  requests?:
    | {
        open(
          spaceId: string,
          jobId: string,
          request: Extract<RequestSubject, { kind: "automation_consent" }>,
        ): void;
      }
    | undefined;
}

function personOf(p: Principal): string {
  if (!p.personId) throw new ApiError("unauthenticated", "Sign in first.");
  return p.personId;
}

/** automations.* (api.md §7). Write tools change the files; the service's sync is what registers them. */
export function registerAutomationTools(registry: ToolRegistry, deps: AutomationToolsDeps): void {
  const svc = (spaceId: string | undefined) => deps.space(spaceId as string);

  /** The job's chat shows the consent where the call is, for the member whose login the automation would use. */
  const askConsent = (
    ctx: { principal: Principal; spaceId: string | undefined },
    view: automationTools.AutomationView,
  ): void => {
    if (ctx.principal.caller !== "job" || !ctx.principal.jobId) return;
    const pending = svc(ctx.spaceId).pendingConsent(view.id);
    if (!pending) return;
    deps.requests?.open(ctx.spaceId as string, ctx.principal.jobId, {
      kind: "automation_consent",
      automationId: view.id,
      name: view.name,
      ...(view.description ? { description: view.description } : {}),
      triggerSummary: view.triggerSummary,
      ...(view.actionType ? { actionType: view.actionType } : {}),
      runAs: { type: "person", id: pending.personId },
      runAsName: pending.name,
    });
  };

  registry.implement(automationTools.automationsList, (_input, ctx) => ({ items: svc(ctx.spaceId).list() }));

  registry.implement(automationTools.automationsCreate, (input, ctx) => {
    const { view, webhookSecret } = svc(ctx.spaceId).create(
      input.file,
      input.definition,
      actorFor(ctx.principal),
    );
    askConsent(ctx, view);
    return { ...view, webhookSecret };
  });

  registry.implement(automationTools.automationsUpdate, (input, ctx) => {
    const view = svc(ctx.spaceId).update(input.id, input.changes, actorFor(ctx.principal));
    askConsent(ctx, view);
    return view;
  });

  registry.implement(automationTools.automationsDelete, (input, ctx) => {
    svc(ctx.spaceId).delete(input.id, actorFor(ctx.principal));
    return { ok: true as const };
  });

  registry.implement(automationTools.automationsEnable, (input, ctx) =>
    svc(ctx.spaceId).setEnabled(input.id, input.enabled, actorFor(ctx.principal)),
  );

  registry.implement(automationTools.automationsRun, async (input, ctx) => {
    const result = await svc(ctx.spaceId).requestRun(input.id, {
      trigger: "manual",
      actor: actorFor(ctx.principal),
    });
    return { runId: result.runId, status: result.status, reason: result.reason };
  });

  registry.implement(automationTools.automationsConsent, (input, ctx) => {
    const view = svc(ctx.spaceId).consent(input.id, personOf(ctx.principal), input.grant, input.revision);
    ctx.audit({
      action: "automation.changed",
      outcome: "success",
      target: { type: "automation", id: input.id, name: view.name },
      context: { automation: input.id },
      details: { change: input.grant ? "consent_granted" : "consent_withdrawn" },
    });
    return view;
  });

  registry.implement(automationTools.automationsRotateSecret, (input, ctx) => {
    const secret = svc(ctx.spaceId).rotateSecret(input.id);
    ctx.audit({
      action: "automation.changed",
      outcome: "success",
      target: { type: "automation", id: input.id },
      context: { automation: input.id },
      details: { change: "webhook_secret_rotated" },
    });
    return secret;
  });

  registry.implement(automationTools.automationsSetWebhookSecret, (input, ctx) => {
    const { path } = svc(ctx.spaceId).setWebhookSecret(input.id, input.secret);
    ctx.audit({
      action: "automation.changed",
      outcome: "success",
      target: { type: "automation", id: input.id },
      context: { automation: input.id },
      details: { change: "webhook_secret_set" },
    });
    return { ok: true as const, path };
  });

  registry.implement(automationTools.automationsRuns, (input, ctx) =>
    svc(ctx.spaceId).runs({
      ...(input.id ? { id: input.id } : {}),
      includeOutput: input.includeOutput,
      ...(input.cursor ? { cursor: input.cursor } : {}),
      limit: input.limit,
    }),
  );
}

export interface StateToolsDeps {
  space(spaceId: string): {
    state: ProgramState;
    /** The program a run executes, to default the namespace to `shared:<program>`. */
    programOfRun(runId: string): string | undefined;
  };
}

/** state.get, state.set, state.delete: durable values for programs in a space's `bin` (cli.md §2). */
export function registerStateTools(registry: ToolRegistry, deps: StateToolsDeps): void {
  const resolve = (spaceId: string | undefined, principal: Principal, given: string | undefined) => {
    const space = deps.space(spaceId as string);
    if (given) return { space, namespace: given };
    const program = principal.runId ? space.programOfRun(principal.runId) : undefined;
    if (!program) {
      throw new ApiError(
        "invalid_input",
        "Say which namespace to use, like shared:<program>. It is only implied for a program an automation runs.",
      );
    }
    return { space, namespace: `shared:${program}` };
  };

  registry.implement(stateTools.stateGet, (input, ctx) => {
    const { space, namespace } = resolve(ctx.spaceId, ctx.principal, input.namespace);
    return space.state.get(namespace, input.key);
  });

  registry.implement(stateTools.stateSet, (input, ctx) => {
    const { space, namespace } = resolve(ctx.spaceId, ctx.principal, input.namespace);
    space.state.set(namespace, input.key, input.value, ctx.principal.personId ?? ctx.principal.runId ?? null);
    return { ok: true as const };
  });

  registry.implement(stateTools.stateDelete, (input, ctx) => {
    const { space, namespace } = resolve(ctx.spaceId, ctx.principal, input.namespace);
    return { removed: space.state.delete(namespace, input.key) };
  });
}
