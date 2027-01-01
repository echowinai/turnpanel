import { ApiError, requestTools } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { RequestService } from "./request-service.js";

/** requests.dismiss (api.md §7). Approving and declining go through the tools the pages use. */
export function registerRequestTools(registry: ToolRegistry, deps: { requests: RequestService }): void {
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
