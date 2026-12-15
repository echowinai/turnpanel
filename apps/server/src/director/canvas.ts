import {
  ApiError,
  type CanvasInteraction,
  type CanvasLiveBindings,
  type DirectorCanvas,
} from "@turnpanel/api";
import {
  applyPatch,
  checkOutcome,
  describeIssues,
  describeOutcome,
  type Surface,
  type SurfaceOutcome,
  surfaceOutcome,
  surfacePatchSchema,
  validateSurface,
} from "@turnpanel/ui-schema";
import type { Database } from "../storage/database.js";

const PRIMARY_ID = "primary";

interface CanvasRow {
  id: string;
  title: string;
  subtitle: string | null;
  icon: string | null;
  surface: string;
  focus: number;
  revision: number;
  last_interaction: string | null;
  created_at: string;
  updated_at: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Merges `$live` into a surface document for validation / outcome checks without mutating input. */
function withLive(surface: Record<string, unknown>, live: CanvasLiveBindings): Record<string, unknown> {
  const existingData = isRecord(surface.data) ? surface.data : {};
  return {
    ...surface,
    data: { ...existingData, live },
  };
}

/** Strips the injected `live` namespace so SQLite only persists Director's own `surface.data`. */
function stripLive(surface: Surface): Record<string, unknown> {
  if (!surface.data || !Object.hasOwn(surface.data, "live")) {
    return surface as unknown as Record<string, unknown>;
  }
  const rest = { ...surface.data };
  delete rest.live;
  const out: Surface = {
    version: surface.version,
    ...(surface.layout ? { layout: surface.layout } : {}),
    ...(surface.icon ? { icon: surface.icon } : {}),
    root: surface.root,
    ...(Object.keys(rest).length > 0 ? { data: rest } : {}),
  };
  return out as unknown as Record<string, unknown>;
}

function rowToCanvas(row: CanvasRow): DirectorCanvas {
  let surface: Record<string, unknown> = { version: 1, root: { type: "empty", title: "Canvas unavailable" } };
  try {
    const parsed = JSON.parse(row.surface) as unknown;
    if (isRecord(parsed)) surface = parsed;
  } catch {
    /* keep fallback */
  }
  let lastInteraction: CanvasInteraction | null = null;
  if (row.last_interaction) {
    try {
      const parsed = JSON.parse(row.last_interaction) as CanvasInteraction;
      if (parsed && typeof parsed.action === "string") lastInteraction = parsed;
    } catch {
      /* ignore malformed */
    }
  }
  return {
    title: row.title,
    subtitle: row.subtitle,
    icon: row.icon,
    surface,
    revision: row.revision,
    focus: row.focus !== 0,
    lastInteraction,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Persistent storage for Director's live Generative UI Canvas (`director_canvas` in the Director space DB).
 * Validates every write and interaction against `@turnpanel/ui-schema` with `$live.*` bindings merged.
 */
export class CanvasStore {
  constructor(
    private readonly db: Database,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  get(): DirectorCanvas | null {
    const row = this.db.get<CanvasRow>("select * from director_canvas where id = ?", [PRIMARY_ID]);
    return row ? rowToCanvas(row) : null;
  }

  set(
    input: {
      title: string;
      subtitle?: string | undefined;
      icon?: string | undefined;
      surface: Record<string, unknown>;
      focus: boolean;
    },
    live: CanvasLiveBindings,
  ): { canvas: DirectorCanvas; units: number } {
    if (isRecord(input.surface.data) && Object.hasOwn(input.surface.data, "live")) {
      throw new ApiError(
        "invalid_input",
        'The "live" key in surface.data is reserved for TurnPanel live bindings ($live.*). Store custom state under other keys.',
      );
    }
    const checked = validateSurface(withLive(input.surface, live));
    if (!checked.ok) {
      throw new ApiError("invalid_input", describeIssues(checked.issues), { issues: checked.issues });
    }
    const cleanSurface = stripLive(checked.surface);
    const existing = this.get();
    const now = this.clock().toISOString();
    const revision = existing ? existing.revision + 1 : 1;
    const createdAt = existing ? existing.createdAt : now;
    const subtitle = input.subtitle ?? null;
    const icon = input.icon ?? (typeof checked.surface.icon === "string" ? checked.surface.icon : null);

    this.db.run(
      `insert into director_canvas (id, title, subtitle, icon, surface, focus, revision, last_interaction, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, null, ?, ?)
       on conflict(id) do update set
         title = excluded.title,
         subtitle = excluded.subtitle,
         icon = excluded.icon,
         surface = excluded.surface,
         focus = excluded.focus,
         revision = excluded.revision,
         last_interaction = null,
         updated_at = excluded.updated_at`,
      [
        PRIMARY_ID,
        input.title,
        subtitle,
        icon,
        JSON.stringify(cleanSurface),
        input.focus ? 1 : 0,
        revision,
        createdAt,
        now,
      ],
    );
    return {
      canvas: {
        title: input.title,
        subtitle,
        icon,
        surface: cleanSurface,
        revision,
        focus: input.focus,
        lastInteraction: null,
        createdAt,
        updatedAt: now,
      },
      units: checked.stats.units,
    };
  }

  patch(
    input: {
      title?: string | undefined;
      subtitle?: string | null | undefined;
      icon?: string | null | undefined;
      patch?: Record<string, unknown> | undefined;
      focus: boolean;
    },
    live: CanvasLiveBindings,
  ): { canvas: DirectorCanvas; units: number } {
    const existing = this.get();
    if (!existing) {
      throw new ApiError("not_found", "No Director Canvas exists yet. Call canvas.set first to create one.");
    }
    let nextSurfaceRecord = existing.surface;
    let units = 0;

    if (input.patch !== undefined) {
      const parsedPatch = surfacePatchSchema.safeParse(input.patch);
      if (!parsedPatch.success) {
        throw new ApiError(
          "invalid_input",
          `The Canvas patch isn't valid: ${parsedPatch.error.issues[0]?.message ?? "check it"}. A patch is { layout?, data?, units?, root? }.`,
        );
      }
      if (parsedPatch.data.data && Object.hasOwn(parsedPatch.data.data, "live")) {
        throw new ApiError(
          "invalid_input",
          'The "live" key in patch.data is reserved for TurnPanel live bindings ($live.*).',
        );
      }
      const merged = withLive(existing.surface, live) as unknown as Surface;
      const applied = applyPatch(merged, parsedPatch.data);
      if (!applied.ok) {
        throw new ApiError("invalid_input", describeIssues(applied.issues), { issues: applied.issues });
      }
      nextSurfaceRecord = stripLive(applied.surface);
      units = applied.stats.units;
    } else {
      const checked = validateSurface(withLive(existing.surface, live));
      if (checked.ok) units = checked.stats.units;
    }

    const title = input.title ?? existing.title;
    const subtitle = input.subtitle === undefined ? existing.subtitle : input.subtitle;
    const icon = input.icon === undefined ? existing.icon : input.icon;
    const now = this.clock().toISOString();
    const revision = existing.revision + 1;

    this.db.run(
      `update director_canvas
          set title = ?, subtitle = ?, icon = ?, surface = ?, focus = ?, revision = ?, updated_at = ?
        where id = ?`,
      [
        title,
        subtitle,
        icon,
        JSON.stringify(nextSurfaceRecord),
        input.focus ? 1 : 0,
        revision,
        now,
        PRIMARY_ID,
      ],
    );

    return {
      canvas: {
        ...existing,
        title,
        subtitle,
        icon,
        surface: nextSurfaceRecord,
        focus: input.focus,
        revision,
        updatedAt: now,
      },
      units,
    };
  }

  clear(): void {
    this.db.run("delete from director_canvas where id = ?", [PRIMARY_ID]);
  }

  interact(
    rawOutcome: unknown,
    live: CanvasLiveBindings,
  ): {
    canvas: DirectorCanvas;
    outcome: SurfaceOutcome;
    action: string;
    summary: string;
    stateUpdated: boolean;
  } {
    const existing = this.get();
    if (!existing) {
      throw new ApiError("not_found", "No Director Canvas is active right now.");
    }
    const parsed = surfaceOutcome.safeParse(rawOutcome);
    if (!parsed.success) {
      throw new ApiError(
        "invalid_input",
        `That isn't an outcome a Canvas surface can report: ${parsed.error.issues[0]?.message ?? "check it"}.`,
      );
    }
    const merged = withLive(existing.surface, live) as unknown as Surface;
    const check = checkOutcome(merged, parsed.data);
    if (!check.ok) {
      throw new ApiError("invalid_input", check.message ?? "This Canvas doesn't offer that control.");
    }

    const summary = describeOutcome(merged, parsed.data);
    const action =
      parsed.data.kind === "action" || parsed.data.kind === "form" ? parsed.data.action : parsed.data.kind;

    let nextSurfaceRecord = existing.surface;
    let stateUpdated = false;
    let revision = existing.revision;

    // Instant client-driven state updates for `set_<key>` actions and `update_state` forms.
    const statePatchData: Record<string, unknown> = {};
    if (
      parsed.data.kind === "action" &&
      parsed.data.action.startsWith("set_") &&
      parsed.data.value !== undefined
    ) {
      const key = parsed.data.action.slice(4);
      if (key && key !== "live") statePatchData[key] = parsed.data.value;
    } else if (
      parsed.data.kind === "form" &&
      (parsed.data.action === "update_state" || parsed.data.action.startsWith("set_"))
    ) {
      for (const [k, v] of Object.entries(parsed.data.values)) {
        if (k && k !== "live") statePatchData[k] = v;
      }
    }

    if (Object.keys(statePatchData).length > 0) {
      const applied = applyPatch(merged, { data: statePatchData });
      if (applied.ok) {
        nextSurfaceRecord = stripLive(applied.surface);
        stateUpdated = true;
        revision = existing.revision + 1;
      }
    }

    const now = this.clock().toISOString();
    const lastInteraction: CanvasInteraction = { action, summary, at: now, stateUpdated };
    this.db.run(
      `update director_canvas
          set surface = ?, revision = ?, last_interaction = ?, updated_at = ?
        where id = ?`,
      [JSON.stringify(nextSurfaceRecord), revision, JSON.stringify(lastInteraction), now, PRIMARY_ID],
    );

    return {
      canvas: {
        ...existing,
        surface: nextSurfaceRecord,
        revision,
        lastInteraction,
        updatedAt: now,
      },
      outcome: parsed.data,
      action,
      summary,
      stateUpdated,
    };
  }
}
