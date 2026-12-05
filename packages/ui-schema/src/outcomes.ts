import { z } from "zod";
import { resolveBindings } from "./binding.js";
import type { Surface, Unit } from "./surface.js";
import { INPUT_UNIT_TYPES, INTERACTIVE_WIDGET_TYPES } from "./units.js";
import { eachUnit, propsOf } from "./validate.js";

/**
 * Trusted units (surfaces.md §3): units that handle data the agent must not see and report only an outcome.
 * Each has a stable id, a contract version and declared outcomes. Adding one is a reviewed change here, never
 * something an agent defines.
 */
export const TRUSTED_UNITS = {
  secret: { id: "turnpanel.secret", version: 1 },
  connect: { id: "turnpanel.connect", version: 1 },
  approve: { id: "turnpanel.approve", version: 1 },
  setting: { id: "turnpanel.setting", version: 1 },
} as const;
export type TrustedUnitType = keyof typeof TRUSTED_UNITS;

const scalar = z.union([z.string().max(2000), z.number(), z.boolean()]);

/** What a person's action reports back. It is a declared outcome, never the DOM or the form at large. */
export const surfaceOutcome = z.union([
  z.strictObject({ kind: z.literal("action"), action: z.string(), value: scalar.optional() }),
  z.strictObject({ kind: z.literal("form"), action: z.string(), values: z.record(z.string(), scalar) }),
  z.strictObject({ kind: z.literal("secret"), saved: z.literal(true), name: z.string() }),
  z.strictObject({ kind: z.literal("secret"), cancelled: z.literal(true) }),
  z.strictObject({ kind: z.literal("connect"), connected: z.literal(true), connection: z.string() }),
  z.strictObject({ kind: z.literal("connect"), cancelled: z.literal(true) }),
  z.strictObject({ kind: z.literal("approve"), approved: z.boolean() }),
  z.strictObject({ kind: z.literal("setting"), changed: z.literal(true), key: z.string() }),
]);
export type SurfaceOutcome = z.infer<typeof surfaceOutcome>;

export interface OutcomeCheck {
  ok: boolean;
  message?: string;
  /** The unit the outcome came from. */
  unit?: Unit;
}

function bound(unit: Unit, surface: Surface): Record<string, unknown> {
  return resolveBindings(propsOf(unit), surface.data) as Record<string, unknown>;
}

/** Whether an outcome is one this surface can produce, so a client can't report an action nobody offered. */
export function checkOutcome(surface: Surface, outcome: SurfaceOutcome): OutcomeCheck {
  const units = [...eachUnit(surface.root)];
  switch (outcome.kind) {
    case "action": {
      for (const unit of units) {
        if (!INPUT_UNIT_TYPES.includes(unit.type) && !INTERACTIVE_WIDGET_TYPES.includes(unit.type)) continue;
        const props = bound(unit, surface);
        if (props.action !== outcome.action) continue;
        if (unit.type === "choice") {
          const options = (props.options as { value: string }[] | undefined) ?? [];
          if (!options.some((o) => o.value === outcome.value)) continue;
        }
        if (unit.type === "compare") {
          const options = (props.options as { id: string }[] | undefined) ?? [];
          if (!options.some((o) => o.id === outcome.value)) continue;
        }
        if (unit.type === "poll") {
          const options = (props.options as { id: string }[] | undefined) ?? [];
          if (!options.some((o) => o.id === outcome.value)) continue;
        }
        if (unit.type === "map") {
          const places = (props.places as { id: string }[] | undefined) ?? [];
          if (!places.some((p) => p.id === outcome.value)) continue;
        }
        if (unit.type === "button" && props.submit) continue;
        return { ok: true, unit };
      }
      return { ok: false, message: `This surface has no control for the action "${outcome.action}".` };
    }
    case "form": {
      for (const unit of units) {
        if (unit.type === "simulator") {
          const props = bound(unit, surface);
          if (props.action !== outcome.action) continue;
          const controls = (props.controls as { name: string }[] | undefined) ?? [];
          const names = new Set(controls.map((c) => c.name));
          const stray = Object.keys(outcome.values).find((k) => !names.has(k));
          if (stray) return { ok: false, message: `This simulator has no control named "${stray}".` };
          return { ok: true, unit };
        }
        if (unit.type !== "fields") continue;
        const inner = [...eachUnit(unit)];
        const submit = inner.find(
          (u) =>
            u.type === "button" && bound(u, surface).submit && bound(u, surface).action === outcome.action,
        );
        if (!submit) continue;
        const names = new Set(
          inner
            .filter((u) => ["input", "textarea", "select", "toggle", "slider", "choice"].includes(u.type))
            .map((u) => String(bound(u, surface).name)),
        );
        const stray = Object.keys(outcome.values).find((k) => !names.has(k));
        if (stray) return { ok: false, message: `This form has no input named "${stray}".` };
        return { ok: true, unit };
      }
      return { ok: false, message: `This surface has no form submitted by "${outcome.action}".` };
    }
    default: {
      const unit = units.find((u) => u.type === outcome.kind);
      return unit ? { ok: true, unit } : { ok: false, message: `This surface has no ${outcome.kind} unit.` };
    }
  }
}

/** The words that reach the job's harness as the next user turn ("Chose: Ship on Friday"). Never carries a secret. */
export function describeOutcome(surface: Surface, outcome: SurfaceOutcome): string {
  const labelOf = (unit: Unit | undefined, fallback: string): string => {
    if (!unit) return fallback;
    const props = bound(unit, surface);
    return typeof props.label === "string" ? props.label : fallback;
  };
  switch (outcome.kind) {
    case "action": {
      const { unit } = checkOutcome(surface, outcome);
      if (unit?.type === "choice") {
        const options = (bound(unit, surface).options as { value: string; label: string }[]) ?? [];
        const chosen = options.find((o) => o.value === outcome.value);
        return `Chose: ${chosen?.label ?? String(outcome.value)}`;
      }
      if (unit?.type === "compare") {
        const options = (bound(unit, surface).options as { id: string; name: string }[]) ?? [];
        const chosen = options.find((o) => o.id === outcome.value);
        return `Chose option: ${chosen?.name ?? String(outcome.value)}`;
      }
      if (unit?.type === "poll") {
        const options = (bound(unit, surface).options as { id: string; label: string }[]) ?? [];
        const chosen = options.find((o) => o.id === outcome.value);
        return `Voted: ${chosen?.label ?? String(outcome.value)}`;
      }
      if (unit?.type === "map") {
        const places = (bound(unit, surface).places as { id: string; name: string }[]) ?? [];
        const chosen = places.find((p) => p.id === outcome.value);
        return `Selected location: ${chosen?.name ?? String(outcome.value)}`;
      }
      if (unit?.type === "calendar") {
        return `Selected slot: ${String(outcome.value ?? "")}`;
      }
      if (unit?.type === "board") {
        return `Updated board: ${String(outcome.value ?? "")}`;
      }
      return outcome.value === undefined
        ? `Pressed: ${labelOf(unit, outcome.action)}`
        : `Pressed: ${labelOf(unit, outcome.action)} (${String(outcome.value)})`;
    }
    case "form": {
      const pairs = Object.entries(outcome.values).map(([k, v]) => `${k}: ${String(v)}`);
      return `Submitted: ${pairs.join(", ") || "(no values)"}`;
    }
    case "secret":
      return "saved" in outcome ? `Saved the secret ${outcome.name}.` : "Declined to save the secret.";
    case "connect":
      return "connected" in outcome ? `Connected: ${outcome.connection}.` : "Declined to connect.";
    case "approve":
      return outcome.approved ? "Approved." : "Declined.";
    case "setting":
      return `Changed the setting ${outcome.key}.`;
  }
}
