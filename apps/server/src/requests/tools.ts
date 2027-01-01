import { ApiError, requestTools, type SpaceRole } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { RequestService } from "./request-service.js";

/** Personal review destinations and explicit dismissal (api.md §7). Only the decision tools can answer. */
export function registerRequestTools(
  registry: ToolRegistry,
  deps: {
    requests: RequestService;
    role(personId: string, spaceId: string): SpaceRole | undefined;
    proposals(spaceId: string, personId: string): { serviceId: string; proposalId: string }[];
  },
): void {
  registry.implement(requestTools.requestsPending, (_, ctx) => {
    const personId = ctx.principal.personId;
    if (!personId) throw new ApiError("unauthenticated", "Sign in first.");
    const spaceId = ctx.spaceId as string;
    const role = deps.role(personId, spaceId);
    if (!role) throw new ApiError("not_found", "Space unavailable.");
    return {
      items: deps.requests.reviews(spaceId, personId, role),
      proposals: role === "viewer" ? [] : deps.proposals(spaceId, personId),
    };
  });
  registry.implement(
    requestTools.requestsHelp,
    (input, ctx) => ({
      requestId: deps.requests.askForHelp(ctx.spaceId as string, ctx.principal, input),
      status: "pending" as const,
    }),
    { listedWhen: (p) => p.caller === "job" },
  );
  registry.implement(requestTools.requestsDecideHelp, (input, ctx) => deps.requests.decideHelp(ctx, input));
  registry.implement(requestTools.requestsDismiss, async (input, ctx) => {
    if (!ctx.principal.personId) throw new ApiError("unauthenticated", "Sign in first.");
    await deps.requests.dismiss(ctx.spaceId as string, input.jobId, input.requestId, {
      type: "person",
      id: ctx.principal.personId,
    });
    return { ok: true as const };
  });
}

/**
 * requests.cleanup (api.md §7): the person's answer to what a job left open at the end of a turn. Only the job's
 * owner or a space admin decides, since closing stops the owner's processes.
 */
export function registerCleanupTool(
  registry: ToolRegistry,
  deps: {
    mayDecide(personId: string, spaceId: string, jobId: string): boolean;
    decide(
      spaceId: string,
      jobId: string,
      requestId: string,
      close: readonly string[],
      personId: string,
    ): Promise<{ closed: string[]; kept: string[] }>;
  },
): void {
  registry.implement(requestTools.requestsCleanup, async (input, ctx) => {
    const personId = ctx.principal.personId;
    if (!personId) throw new ApiError("unauthenticated", "Sign in first.");
    const spaceId = ctx.spaceId as string;
    if (!deps.mayDecide(personId, spaceId, input.jobId))
      throw new ApiError("forbidden", "Only the job's owner or a space admin can close what it left open.");
    const done = await deps.decide(spaceId, input.jobId, input.requestId, input.close, personId);
    return { ok: true as const, ...done };
  });
}
