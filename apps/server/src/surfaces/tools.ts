import { ApiError, type Principal, surfaceTools as uiTools } from "@turnpanel/api";
import { SURFACE_VERSION, UNIT_SPECS, UNIT_TYPES, type UnitType, unitTypeSchema } from "@turnpanel/ui-schema";
import { z } from "zod";
import type { ToolRegistry } from "../registry/registry.js";
import type { SurfaceService } from "./surface-service.js";

export interface SurfaceToolsDeps {
  surfaces: SurfaceService;
  /** The job a run belongs to, when it has one (an automation's job run); a program run names the job itself. */
  jobOfRun?(spaceId: string, runId: string): string | undefined;
}

/** A job shows surfaces in its own job; a run names the job, or has one of its own. */
function targetJob(
  deps: SurfaceToolsDeps,
  principal: Principal,
  spaceId: string,
  given: string | undefined,
): string {
  if (principal.caller === "job") {
    if (given && given !== principal.jobId) {
      throw new ApiError("forbidden", "A job can show surfaces only in its own job. Leave jobId out.");
    }
    return principal.jobId as string;
  }
  const own = principal.runId ? deps.jobOfRun?.(spaceId, principal.runId) : undefined;
  const jobId = given ?? own;
  if (!jobId) throw new ApiError("invalid_input", "Say which job to show it in with jobId.");
  return jobId;
}

const surfaceExamples = [
  {
    title: "Explain a result",
    surface: {
      version: SURFACE_VERSION,
      root: {
        type: "stack",
        children: [
          { type: "heading", text: "Import complete" },
          { type: "text", text: "Imported 24 files. The two duplicates were skipped." },
        ],
      },
    },
  },
  {
    title: "Compare options",
    surface: {
      version: SURFACE_VERSION,
      root: {
        type: "table",
        columns: [
          { key: "plan", label: "Plan" },
          { key: "days", label: "Days" },
        ],
        rows: [
          { plan: "Standard", days: 5 },
          { plan: "Express", days: 2 },
        ],
      },
    },
  },
  {
    title: "Summarize an inventory count",
    surface: {
      version: SURFACE_VERSION,
      root: {
        type: "stack",
        children: [
          {
            type: "chart",
            title: "Stock change by site",
            unit: "items",
            items: [
              { label: "North", value: 12 },
              { label: "West", value: -7 },
            ],
          },
          {
            type: "disclosure",
            label: "How the stock change was calculated",
            children: [{ type: "text", text: "Current count minus the previous count." }],
          },
        ],
      },
    },
  },
  {
    title: "Brief someone on a rollout",
    surface: {
      version: SURFACE_VERSION,
      root: {
        type: "stack",
        children: [
          {
            type: "timeline",
            items: [
              { title: "Pilot complete", when: "Monday", status: "done" },
              { title: "Open the rollout", when: "Thursday", status: "planned" },
            ],
          },
          { type: "code", language: "sh", code: "git status --short" },
          { type: "quote", text: "Start with the pilot group.", source: "Rollout brief" },
        ],
      },
    },
  },
  {
    title: "Show a current result beside the next step",
    surface: {
      version: SURFACE_VERSION,
      root: {
        type: "columns",
        ratio: "wide-start",
        children: [
          {
            type: "column",
            gap: "sm",
            children: [
              { type: "heading", text: "Import summary" },
              {
                type: "grid",
                columns: 2,
                children: [
                  { type: "metric", label: "Imported", value: 24 },
                  { type: "metric", label: "Skipped", value: 2 },
                ],
              },
            ],
          },
          {
            type: "section",
            title: "Next step",
            children: [
              { type: "text", text: "Review the two skipped files." },
              {
                type: "row",
                stackOnNarrow: true,
                children: [{ type: "button", label: "Open report", path: "import-report.pdf" }],
              },
            ],
          },
        ],
      },
    },
  },
  {
    title: "Choose a delivery day",
    surface: {
      version: SURFACE_VERSION,
      root: {
        type: "choice",
        name: "day",
        action: "schedule",
        options: [
          { value: "mon", label: "Monday" },
          { value: "fri", label: "Friday" },
        ],
      },
    },
  },
  {
    title: "Track an import",
    surface: {
      version: SURFACE_VERSION,
      root: { type: "progress", id: "import", label: "Importing files", value: 0.25 },
    },
  },
];

function describeUnit(type: UnitType) {
  const { category, summary, children, childCount } = UNIT_SPECS[type];
  return { type, category, summary, childCount, children: children === "any" ? children : children?.slice() };
}

/** ui.describe, ui.show, ui.update and ui.respond (surfaces.md). Validation is ui-schema's; the job events are the record. */
export function registerSurfaceTools(registry: ToolRegistry, deps: SurfaceToolsDeps): void {
  registry.implement(uiTools.uiDescribe, ({ type }) => {
    if (type === undefined) {
      return {
        units: UNIT_TYPES.map(describeUnit),
        examples: surfaceExamples,
      };
    }
    const parsed = unitTypeSchema.safeParse(type);
    if (!parsed.success) {
      throw new ApiError(
        "invalid_input",
        "Unknown component type. Call ui.describe without a type to list them.",
      );
    }
    const { props } = UNIT_SPECS[parsed.data];
    return {
      units: [
        {
          ...describeUnit(parsed.data),
          props: z.toJSONSchema(props, { io: "input", unrepresentable: "any" }),
        },
      ],
    };
  });

  registry.implement(uiTools.uiShow, (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    const jobId = targetJob(deps, ctx.principal, spaceId, input.jobId);
    return deps.surfaces.show(spaceId, jobId, input.surface, input.title);
  });

  registry.implement(uiTools.uiUpdate, (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    const jobId = targetJob(deps, ctx.principal, spaceId, input.jobId);
    return deps.surfaces.update(spaceId, jobId, input.surfaceId, input.patch);
  });

  registry.implement(uiTools.uiRespond, (input, ctx) =>
    deps.surfaces.respond(ctx.spaceId as string, input.jobId, input.surfaceId, input.outcome, ctx.principal),
  );
}
