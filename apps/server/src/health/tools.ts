import { ApiError, healthTools as t } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { HealthService } from "./service.js";

export interface HealthToolsDeps {
  service: HealthService;
}

/**
 * health.* tools (health.md). With a `space` the tool is `space_admin` on that space and without one it is
 * `workspace_admin`; the broker decides both from the definition's `spaceFrom`, so handlers don't check roles.
 */
export function registerHealthTools(registry: ToolRegistry, deps: HealthToolsDeps): void {
  const { service } = deps;

  registry.implement(t.healthChecks, async (input, _ctx) => {
    return service.run({ space: input.space });
  });

  registry.implement(t.healthLogs, (input, _ctx) => {
    return service.logs(input);
  });

  registry.implement(t.healthReport, async (input, ctx) => {
    if (input.action === "send") {
      const existing = service.reports.load(input.reportId);
      // A report built for one scope is only sent by someone who may see that scope.
      if ((existing.meta.space ?? undefined) !== input.space) {
        throw new ApiError(
          "forbidden",
          "That report was built for a different scope. Name the same space it was built for, or none if it covers the whole node.",
        );
      }
      const sent = await service.reports.send(input.reportId);
      ctx.audit({
        action: "health.report_sent",
        outcome: "success",
        target: { type: "report", id: input.reportId, ...(input.space ? { space: input.space } : {}) },
        details: { destination: sent.destination },
      });
      return {
        reportId: sent.meta.id,
        createdAt: sent.meta.createdAt,
        path: sent.path,
        files: sent.files,
        sentTo: sent.destination,
        reference: sent.reference,
        sendUnavailable: null,
      };
    }
    // The checks in the bundle are the ones this caller may see.
    const readout = await service.run({ space: input.space });
    const built = service.reports.create({
      description: input.description,
      space: input.space,
      hours: input.hours,
      checks: readout.checks,
      createdBy: ctx.principal.personId,
    });
    ctx.audit({
      action: "health.report_created",
      outcome: "success",
      target: { type: "report", id: built.meta.id, ...(input.space ? { space: input.space } : {}) },
      details: { files: built.files.length, hours: input.hours },
    });
    return {
      reportId: built.meta.id,
      createdAt: built.meta.createdAt,
      path: built.path,
      files: built.files,
      sentTo: null,
      reference: null,
      sendUnavailable: service.reports.sendUnavailable(),
    };
  });
}
