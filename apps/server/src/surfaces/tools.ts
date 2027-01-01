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
  // A Director shows surfaces in its own Director job, as a job does in its own (director.md §9).
  if (principal.caller === "job" || principal.caller === "director") {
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
          { type: "heading", text: "Import complete", level: 3 },
          { type: "text", variant: "lead", weight: "semibold", text: "24 files imported" },
          { type: "text", variant: "hint", text: "Two duplicates were skipped." },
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
  {
    title: "Tiled KPI and charts dashboard",
    surface: {
      version: SURFACE_VERSION,
      layout: "tiled",
      icon: "📊",
      root: {
        type: "stack",
        children: [
          {
            type: "pane",
            span: 4,
            children: [
              {
                type: "metric",
                icon: "✅",
                label: "Jobs completed",
                value: "1,428",
                unit: "7d",
                change: "+14%",
                tone: "success",
                sparkline: [148, 172, 165, 204, 219, 241, 279],
              },
            ],
          },
          {
            type: "pane",
            icon: "📈",
            title: "Throughput",
            span: 8,
            children: [
              {
                type: "chart",
                variant: "area",
                title: "Tokens by runtime",
                unit: "k tok",
                categories: ["Mon", "Tue", "Wed", "Thu", "Fri"],
                series: [
                  { id: "local", label: "Local", values: [420, 480, 510, 590, 640] },
                  { id: "cloud", label: "Hosted", values: [290, 260, 245, 230, 210] },
                ],
              },
            ],
          },
          {
            type: "pane",
            icon: "💳",
            title: "Spend split",
            span: 6,
            children: [
              {
                type: "chart",
                variant: "donut",
                title: "Monthly runtime cost",
                unit: "USD",
                items: [
                  { id: "hosted", label: "Hosted Models", value: 184 },
                  { id: "vm", label: "MicroVM Nodes", value: 96 },
                  { id: "backup", label: "Offsite Backups", value: 42 },
                ],
              },
            ],
          },
        ],
      },
    },
  },
  {
    title: "Explore locations on OpenStreetMap",
    surface: {
      version: SURFACE_VERSION,
      layout: "single",
      icon: "🗺️",
      root: {
        type: "map",
        title: "Offsite Venues",
        places: [
          {
            id: "p1",
            name: "Loomworks Co-op",
            icon: "🏢",
            category: "Workspace",
            address: "412 NW Alder Way",
            lat: 45.5262,
            lng: -122.6814,
            walkMin: 4,
            note: "Primary studio with fiber and quiet rooms.",
          },
          {
            id: "p2",
            name: "Harborline Roasters",
            icon: "☕",
            category: "Food",
            address: "218 NW Dockside Ave",
            lat: 45.5245,
            lng: -122.6742,
            walkMin: 7,
            note: "Morning briefing spot with group tables.",
          },
        ],
        route: ["p1", "p2"],
        action: "choose_venue",
      },
    },
  },
  {
    title: "Compare runtime options side by side",
    surface: {
      version: SURFACE_VERSION,
      layout: "single",
      icon: "⚖️",
      root: {
        type: "compare",
        options: [
          {
            id: "local",
            name: "Local Apple Silicon",
            icon: "💻",
            price: "$0 / mo",
            tag: "Private default",
            recommended: true,
            specs: { Latency: "28 ms", Privacy: "On-device", AirGap: "Yes" },
          },
          {
            id: "team",
            name: "Team Linux Node",
            icon: "🖥️",
            price: "$48 / mo",
            tag: "Shared",
            specs: { Latency: "42 ms", Privacy: "Self-hosted VPC", AirGap: "Yes" },
          },
        ],
        action: "select_runtime",
      },
    },
  },
  {
    title: "Pick a meeting slot on a calendar",
    surface: {
      version: SURFACE_VERSION,
      layout: "single",
      icon: "📅",
      root: {
        type: "calendar",
        year: 2026,
        month: 12,
        timezone: "America/Chicago",
        selectedDay: 9,
        events: [{ day: 9, time: "09:30", title: "Release sign-off", who: "Nadia" }],
        slots: ["10:30", "13:00", "15:30"],
        action: "book_slot",
      },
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
