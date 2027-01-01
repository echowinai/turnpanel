import { ApiError, envTools, isPersonalCaller, type Principal, serviceTools } from "@turnpanel/api";
import type { CallContext, ToolRegistry } from "../registry/registry.js";
import type { ServiceSupervisor } from "./supervisor.js";

type ServiceActor = serviceTools.ServiceActor;

export interface ServiceToolsDeps {
  isContainer?(id: string): boolean;

  importProfile?(id: string, user: string): Promise<"missing" | "existing" | "claimed" | "imported">;
  installDesktop?(id: string, member: string): Promise<string>;
  reviewed?(personId: string, spaceId: string, serviceId: string, approved: boolean): void;
  requestReview?(spaceId: string, personId: string, service: serviceTools.ServiceView): void;
  /** The services of a space on this node. */
  space(spaceId: string): ServiceSupervisor;
  /** A person's short id, which names their Linux user in a space. */
  shortIdOf(personId: string): string | undefined;
}

/** Who a call is, as a service records its creator and its last editor. */
export function actorOf(p: Principal): Omit<ServiceActor, "name"> {
  const personId = p.personId ?? null;
  switch (p.caller) {
    case "director":
    case "job":
      return { type: p.caller, id: p.jobId ?? "unknown", personId };
    case "run":
      return { type: "run", id: p.runId ?? "unknown", personId };
    case "key":
      return { type: "key", id: p.keyId ?? "unknown", personId };
    case "app":
      return { type: "app", id: p.appId ?? "unknown", personId };
    case "session":
      return { type: "person", id: personId ?? "unknown", personId };
    default:
      return { type: "system", id: "system", personId: null };
  }
}

/**
 * Who a service runs as (services.md §3): the space's service user, or the person behind the call, who is the same
 * Linux user their jobs already run as. Nobody can make a service run as someone else, so no one's login is put
 * to work without them.
 */
function runAsFor(principal: Principal, asked: string | undefined, deps: ServiceToolsDeps): string {
  const mine = principal.personId ? deps.shortIdOf(principal.personId) : undefined;
  if (asked === undefined) return mine ?? "space";
  if (asked === "space" || asked === mine) return asked;
  throw new ApiError(
    "forbidden",
    mine
      ? `A service runs as the space ("space") or as you ("${mine}"), never as someone else.`
      : 'With no person behind this call, a service can only run as the space ("space").',
  );
}

/** services.* (services.md §6). People and agents change the same rows, so the UI and the API always agree. */
export function registerServiceTools(registry: ToolRegistry, deps: ServiceToolsDeps): void {
  const svc = (ctx: CallContext) => deps.space(ctx.spaceId as string);
  const audit = (
    ctx: CallContext,
    action: "service.created" | "service.changed" | "service.started" | "service.stopped" | "service.deleted",
    view: { id: string; name: string },
    details: Record<string, unknown> = {},
  ) =>
    ctx.audit({
      action,
      outcome: "success",
      target: { type: "service", id: view.id, name: view.name },
      context: { service: view.id },
      details,
    });

  registry.implement(serviceTools.desktopPrepare, async (input, ctx) => {
    if (!ctx.spaceId || !deps.installDesktop || !deps.isContainer?.(ctx.spaceId))
      throw new ApiError("invalid_input", "Choose a running container space.");
    const member = ctx.principal.personId && deps.shortIdOf(ctx.principal.personId);
    if (!member || !ctx.principal.personId || !isPersonalCaller(ctx.principal))
      throw new ApiError("forbidden", "Use a member session.");
    if (input.importProfile && (!deps.importProfile || ctx.principal.caller !== "session"))
      throw new ApiError("forbidden", "Sign in to import the old browser profile.");
    const name = `desktop-${member}`;

    const existing = () =>
      svc(ctx)
        .list()
        .find((s) => s.name === name);
    const state = envTools.spaceEnvInfo.parse(await ctx.call("space.env.add", { sets: ["desktop"] }));
    if (state.pending || state.error || !envTools.packageSets.desktop.every((p) => state.installed?.[p]))
      return {
        status: "blocked" as const,
        next: state.error || "Wait for desktop packages to install in a running container, then retry.",
      };
    const program = await deps.installDesktop(ctx.spaceId, member);
    const command = [program, "run"];
    const check = `${program} check`;
    const service =
      existing() ??
      serviceTools.servicesCreate.output.parse(
        await ctx.call("services.create", {
          definition: {
            name,
            command,
            description: "TurnPanel desktop · Sway · 1280 × 800",
            runAs: member,
            startOnBoot: false,
            restart: { policy: "never" },
            healthCheck: { type: "command", command: check, intervalSeconds: 10, startSeconds: 3 },
          },
          start: true,
        }),
      ).service;
    if (
      service.runAs !== member ||
      service.createdBy.personId !== ctx.principal.personId ||
      JSON.stringify(service.definition.command) !== JSON.stringify(command) ||
      service.definition.healthCheck?.command !== check
    )
      throw new ApiError("conflict", "Another service uses the desktop name. Review it in Services.");
    const result = {
      ...(input.importProfile && deps.importProfile
        ? { profile: await deps.importProfile(ctx.spaceId, `m-${member}`) }
        : {}),
      serviceId: service.id,
    };
    if (service.authorization.state !== "member")
      return {
        ...result,
        status: "approval_required" as const,
        next: "Review and authorize your desktop in Services.",
      };
    if (service.status === "running" && service.health === "healthy")
      return { ...result, status: "ready" as const, next: "The desktop is running." };
    if (service.status === "failed")
      return {
        ...result,
        status: "blocked" as const,
        next: "Inspect the desktop service log before restarting.",
      };
    if (service.status === "stopped")
      return { ...result, status: "stopped" as const, next: "Start the desktop with services.start." };
    return { ...result, status: "starting" as const, next: "Check services.get for a healthy desktop." };
  });
  registry.implement(serviceTools.servicesList, (_input, ctx) => ({ items: svc(ctx).list() }));

  registry.implement(serviceTools.servicesGet, (input, ctx) => {
    const s = svc(ctx);
    const service = s.get(input.id);
    const pendingUpdate =
      ctx.principal.caller === "session" && ctx.principal.personId
        ? s.pendingUpdate(service.id, ctx.principal.personId)
        : undefined;
    return {
      service,
      ...(pendingUpdate ? { pendingUpdate } : {}),
      logs: input.lines > 0 ? s.tail(service.id, input.lines).lines : [],
    };
  });

  registry.implement(serviceTools.servicesCreate, async (input, ctx) => {
    const definition = { ...input.definition, runAs: runAsFor(ctx.principal, input.definition.runAs, deps) };
    let service = await svc(ctx).create(definition, actorOf(ctx.principal), {
      start: input.start,
      needsConsent: definition.runAs !== "space",
    });
    audit(ctx, "service.created", service, { started: input.start });
    let forward: { ok: boolean; message: string | null } | null = null;
    if (definition.forward && definition.port !== undefined) {
      // The same forward the caller would get from ports.forward, so a person confirms an agent's as usual.
      try {
        const answer = (await ctx.call("ports.forward", { port: definition.port }, ctx.spaceId)) as {
          needsConfirmation?: boolean;
        };
        forward = {
          ok: true,
          message: answer.needsConfirmation
            ? "The person has to allow the forward on the Ports page first."
            : null,
        };
      } catch (e) {
        forward = { ok: false, message: e instanceof Error ? e.message : String(e) };
      }
      service = svc(ctx).get(service.id);
    }
    return { service, forward };
  });

  registry.implement(serviceTools.servicesUpdate, async (input, ctx) => {
    const changes = { ...input.changes };
    if ("runAs" in changes && changes.runAs !== null)
      changes.runAs = runAsFor(ctx.principal, String(changes.runAs), deps);
    const by = actorOf(ctx.principal);
    const result = await svc(ctx).update(input.id, changes, by);
    audit(ctx, "service.changed", result.service, {
      keys: Object.keys(input.changes).slice(0, 20),
      restarted: result.restarted,
      ...(result.proposalId
        ? {
            decision: "proposed",
            proposalId: result.proposalId,
            proposerType: by.type,
            proposerId: by.id,
            memberId: by.personId,
          }
        : {}),
    });
    if (result.proposalId && by.personId)
      deps.requestReview?.(ctx.spaceId as string, by.personId, result.service);
    return result;
  });

  registry.implement(serviceTools.servicesReviewUpdate, (input, ctx) => {
    const personId = ctx.principal.personId;
    const shortId = personId && deps.shortIdOf(personId);
    if (ctx.principal.caller !== "session" || !personId || !shortId)
      throw new ApiError("forbidden", "Sign in to review a service update.");
    return svc(ctx).reviewUpdate(input.id, personId, shortId, input.proposalId, input.approve, (row, by) => {
      audit(ctx, "service.changed", row, {
        decision: input.approve ? "approved" : "rejected",
        proposalId: input.proposalId,
        proposerType: by.type,
        proposerId: by.id,
        memberId: personId,
      });
      deps.reviewed?.(personId, ctx.spaceId as string, row.id, input.approve);
    });
  });

  registry.implement(serviceTools.servicesConsent, async (input, ctx) => {
    const personId = ctx.principal.personId;
    const shortId = personId && deps.shortIdOf(personId);
    if (ctx.principal.caller !== "session" || !personId || !shortId)
      throw new ApiError("forbidden", "Sign in to authorize a service.");
    const service = await svc(ctx).consent(input.id, personId, shortId, input.grant, input.revision);
    audit(ctx, "service.changed", service, { authorization: input.grant ? "granted" : "withdrawn" });
    return { service };
  });

  registry.implement(serviceTools.servicesStart, async (input, ctx) => {
    const service = await svc(ctx).start(input.id);
    audit(ctx, "service.started", service);
    return { service };
  });

  registry.implement(serviceTools.servicesStop, async (input, ctx) => {
    const service = await svc(ctx).stop(input.id);
    audit(ctx, "service.stopped", service);
    return { service };
  });

  registry.implement(serviceTools.servicesRestart, async (input, ctx) => {
    const service = await svc(ctx).restart(input.id);
    audit(ctx, "service.started", service, { restart: true });
    return { service };
  });

  registry.implement(serviceTools.servicesLogs, (input, ctx) =>
    svc(ctx).tail(input.id, input.lines, input.grep),
  );

  registry.implement(serviceTools.servicesDelete, async (input, ctx) => {
    const s = svc(ctx);
    const row = s.require(input.id);
    await s.delete(row.id);
    audit(ctx, "service.deleted", row);
    return { ok: true as const };
  });
}
