import { eachUnit, type Surface, type Unit, unitProps } from "@turnpanel/ui-schema";
import type { FormValue } from "./context";

const INPUT_TYPES = new Set(["input", "textarea", "select", "toggle", "slider", "choice"]);

/** The named input units inside a unit, with their drawn props. */
export function* eachInput(
  root: Unit,
  surface: Surface,
): Generator<{ unit: Unit; props: Record<string, unknown> }> {
  for (const unit of eachUnit(root)) {
    if (INPUT_TYPES.has(unit.type)) yield { unit, props: unitProps(unit, surface) };
  }
}

/** The values a form reports for inputs the person didn't touch: each input's own starting value. */
export function defaultsOf(button: Unit, surface: Surface): Record<string, FormValue> {
  const owner = findFields(surface.root, button);
  const out: Record<string, FormValue> = {};
  if (!owner) return out;
  for (const { unit, props } of eachInput(owner, surface)) {
    const name = String(props.name);
    if (unit.type === "toggle") out[name] = props.value === true;
    else if (unit.type === "slider")
      out[name] = typeof props.value === "number" ? props.value : Number(props.min);
    else if (unit.type === "select") {
      const options = (props.options as { value: string }[]) ?? [];
      out[name] = typeof props.value === "string" ? props.value : (options[0]?.value ?? "");
    } else if (unit.type === "choice") {
      if (typeof props.action !== "string" && props.reply !== true) out[name] = "";
    } else out[name] = typeof props.value === "string" ? props.value : "";
  }
  return out;
}

/** The nearest `fields` unit that contains the button. */
function findFields(root: Unit, target: Unit, current?: Unit): Unit | undefined {
  const here = root.type === "fields" ? root : current;
  if (root === target) return here;
  for (const child of root.children ?? []) {
    const found = findFields(child, target, here);
    if (found) return found;
  }
  return undefined;
}

/** Names of required inputs that are still empty. */
export function missingRequired(fields: Unit, surface: Surface, values: Record<string, FormValue>): string[] {
  const missing: string[] = [];
  for (const { props } of eachInput(fields, surface)) {
    if (props.required !== true) continue;
    const name = String(props.name);
    const v = values[name] ?? props.value;
    if (v === undefined || v === "") missing.push(String(props.label ?? name));
  }
  return missing;
}
