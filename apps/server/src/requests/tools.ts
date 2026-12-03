import { ApiError, requestTools } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { RequestService } from "./request-service.js";

/** requests.dismiss (api.md §7). Approving and declining go through the tools the pages use. */
export function registerRequestTools(registry: ToolRegistry, deps: { requests: RequestService }): void {
  registry.implement(requestTools.requestsDismiss, async (input, ctx) => {
    if (!ctx.principal.personId) throw new ApiError("unauthenticated", "Sign in first.");
    await deps.requests.dismiss(ctx.spaceId as string, input.jobId, input.requestId, {
      type: "person",
      id: ctx.principal.personId,
    });
    return { ok: true as const };
  });
}
