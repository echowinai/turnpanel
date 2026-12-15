import { CheckIcon, ChevronUpDownIcon } from "@heroicons/react/16/solid";
import {
  Checkbox,
  RadioGroup as RadixRadioGroup,
  Select as RadixSelect,
  Switch as RadixSwitch,
} from "radix-ui";
import { type ReactNode, useId } from "react";
import { floatLayer } from "./button";

/**
 * Styled form controls on Radix, so they look and behave the same in every browser and on every platform
 * (design.md: Components, Inputs). Each one has the input fill: well at rest, wash on hover, a splash ring on
 * focus. Native selects, checkboxes and radios are not used in product screens.
 */

const ring =
  "focus-visible:outline-none focus-visible:shadow-[0_0_0_1px_var(--color-splash),0_0_0_4px_color-mix(in_oklab,var(--color-splash)_28%,transparent)]";

export interface Option<V extends string = string> {
  value: V;
  label: string;
  /** One quiet line under the label (rows) or after it (menus). */
  hint?: string;
  disabled?: boolean;
}

// Radix reserves "" for "nothing chosen", so an option whose value is the empty string travels as this.
const EMPTY = "__empty__";
const toRadix = (v: string) => (v === "" ? EMPTY : v);
const fromRadix = (v: string) => (v === EMPTY ? "" : v);

/** A dropdown for one choice from a short list. `label` names it for assistive technology when no <label> wraps it. */
export function Select<V extends string = string>({
  value,
  onValueChange,
  options,
  placeholder = "Choose",
  label,
  id,
  disabled,
  className = "",
  size = "md",
  width,
  contentLayer = "z-[60]",
}: {
  value: V;
  onValueChange: (value: V) => void;
  options: readonly Option<V>[];
  placeholder?: string;
  label?: string;
  id?: string;
  disabled?: boolean;
  className?: string;
  /** `sm` is for filters and in-row use (32px; 44px on touch). */
  size?: "md" | "sm";
  /** A fixed width class such as "w-40"; without it the select fills its container. */
  width?: string;
  /** Layer for a select opened inside a higher portal. */
  contentLayer?: string;
}) {
  const chosen = options.find((o) => o.value === value);
  return (
    <RadixSelect.Root
      value={toRadix(value)}
      onValueChange={(v) => onValueChange(fromRadix(v) as V)}
      disabled={disabled}
    >
      <RadixSelect.Trigger
        id={id}
        aria-label={label}
        className={`inline-flex ${width ?? "w-full"} items-center justify-between gap-2 rounded-sm bg-well px-3 text-left text-ui text-ink transition-[background-color,box-shadow] duration-[240ms] ease-out hover:bg-wash disabled:pointer-events-none disabled:opacity-50 data-[state=open]:bg-sheet data-[state=open]:shadow-[0_0_0_1px_var(--color-splash)] ${ring} ${
          size === "sm" ? "h-8 coarse:h-11" : "h-10"
        } ${className}`}
      >
        <span className={`min-w-0 flex-1 truncate ${chosen ? "" : "text-ink-subtle"}`}>
          <RadixSelect.Value placeholder={placeholder}>{chosen?.label}</RadixSelect.Value>
        </span>
        <RadixSelect.Icon>
          <ChevronUpDownIcon aria-hidden="true" className="size-4 shrink-0 text-ink-subtle" />
        </RadixSelect.Icon>
      </RadixSelect.Trigger>
      <RadixSelect.Portal>
        <RadixSelect.Content
          position="popper"
          sideOffset={4}
          collisionPadding={8}
          className={`${floatLayer} pop-in ${contentLayer} max-h-[min(20rem,var(--radix-select-content-available-height))] min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-md`}
        >
          <RadixSelect.Viewport className="flex flex-col gap-0.5 p-1.5">
            {options.map((o) => (
              <RadixSelect.Item
                key={o.value}
                value={toRadix(o.value)}
                disabled={o.disabled}
                className="flex min-h-9 cursor-pointer items-center gap-2 rounded-sm px-3 py-1.5 text-ui text-ink outline-none data-[disabled]:opacity-50 data-[highlighted]:bg-wash coarse:min-h-11"
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <RadixSelect.ItemText>{o.label}</RadixSelect.ItemText>
                  {o.hint ? <span className="truncate text-micro text-ink-subtle">{o.hint}</span> : null}
                </span>
                <RadixSelect.ItemIndicator>
                  <CheckIcon aria-hidden="true" className="size-4 text-[var(--color-splash)]" />
                </RadixSelect.ItemIndicator>
              </RadixSelect.Item>
            ))}
          </RadixSelect.Viewport>
        </RadixSelect.Content>
      </RadixSelect.Portal>
    </RadixSelect.Root>
  );
}

const box = `flex size-5 shrink-0 items-center justify-center rounded-xs bg-[color-mix(in_oklab,var(--color-ink)_14%,var(--color-sheet))] text-primary-content transition-colors duration-[140ms] hover:bg-[color-mix(in_oklab,var(--color-ink)_22%,var(--color-sheet))] disabled:opacity-50 data-[state=checked]:bg-[var(--color-splash)] data-[state=checked]:hover:brightness-[.92] coarse:size-6 ${ring}`;

/** The box alone, for a row that is its own label (a file to choose); `label` is its accessible name. */
export function CheckBox({
  label,
  checked,
  onCheckedChange,
  disabled,
  className = "",
  tabIndex,
}: {
  label: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean | undefined;
  className?: string;
  tabIndex?: number;
}) {
  return (
    <Checkbox.Root
      aria-label={label}
      checked={checked}
      disabled={disabled}
      tabIndex={tabIndex}
      onCheckedChange={(c) => onCheckedChange(c === true)}
      className={`${box} ${className}`}
    >
      <Checkbox.Indicator>
        <CheckIcon aria-hidden="true" className="size-4" />
      </Checkbox.Indicator>
    </Checkbox.Root>
  );
}

/** A checkbox with its label beside it. `onCheckedChange` gets a plain boolean. */
export function Check({
  label,
  hint,
  checked,
  onCheckedChange,
  disabled,
  className = "",
}: {
  label: ReactNode;
  hint?: ReactNode;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  className?: string;
}) {
  const id = useId();
  return (
    <div className={`flex items-start gap-3 ${className}`}>
      <Checkbox.Root
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(c) => onCheckedChange(c === true)}
        className={`mt-px ${box}`}
      >
        <Checkbox.Indicator>
          <CheckIcon aria-hidden="true" className="size-4" />
        </Checkbox.Indicator>
      </Checkbox.Root>
      <label htmlFor={id} className="flex min-w-0 flex-col text-ui text-ink">
        {label}
        {hint ? <span className="text-micro text-ink-subtle">{hint}</span> : null}
      </label>
    </div>
  );
}

/** An on or off setting that takes effect as it is flipped. The switch is the control; `label` names it. */
export function Switch({
  checked,
  onCheckedChange,
  label,
  disabled,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** Accessible name; visible text belongs beside it in a SettingRow. */
  label: string;
  disabled?: boolean;
}) {
  return (
    <RadixSwitch.Root
      aria-label={label}
      checked={checked}
      disabled={disabled}
      onCheckedChange={onCheckedChange}
      className={`prism-switch relative h-6 w-10 shrink-0 rounded-full bg-[color-mix(in_oklab,var(--color-ink)_18%,var(--color-sheet))] transition-colors duration-[140ms] disabled:opacity-50 data-[state=checked]:bg-[var(--color-accent)] coarse:h-7 coarse:w-12 ${ring}`}
    >
      <RadixSwitch.Thumb className="block size-4 translate-x-1 rounded-full bg-sheet transition-transform duration-[140ms] ease-out data-[state=checked]:translate-x-5 data-[state=checked]:bg-primary-content coarse:size-5 coarse:data-[state=checked]:translate-x-6" />
    </RadixSwitch.Root>
  );
}

/**
 * One choice from a few, shown as rows (a label, a quiet line of words) or as a segmented strip for short
 * filters. Both are one radio group: arrow keys move, Tab leaves.
 */
export function RadioGroup<V extends string = string>({
  value,
  onValueChange,
  options,
  label,
  variant = "rows",
  disabled,
  className = "",
}: {
  value: V;
  onValueChange: (value: V) => void;
  options: readonly Option<V>[];
  label: string;
  variant?: "rows" | "segmented";
  disabled?: boolean;
  className?: string;
}) {
  if (variant === "segmented") {
    return (
      <RadixRadioGroup.Root
        aria-label={label}
        value={value}
        onValueChange={(v) => onValueChange(v as V)}
        disabled={disabled}
        orientation="horizontal"
        className={`inline-flex gap-0.5 rounded-sm bg-well p-0.5 ${className}`}
      >
        {options.map((o) => (
          <RadixRadioGroup.Item
            key={o.value}
            value={o.value}
            disabled={o.disabled}
            className={`h-7 rounded-xs px-3 text-ui text-ink-muted transition-colors duration-[140ms] hover:text-ink disabled:opacity-50 data-[state=checked]:bg-sheet data-[state=checked]:font-medium data-[state=checked]:text-ink coarse:h-10 ${ring}`}
          >
            {o.label}
          </RadixRadioGroup.Item>
        ))}
      </RadixRadioGroup.Root>
    );
  }
  return (
    <RadixRadioGroup.Root
      aria-label={label}
      value={value}
      onValueChange={(v) => onValueChange(v as V)}
      disabled={disabled}
      className={`flex flex-col gap-1 ${className}`}
    >
      {options.map((o) => (
        <RadioRow key={o.value} option={o} chosen={o.value === value} />
      ))}
    </RadixRadioGroup.Root>
  );
}

function RadioRow({ option, chosen }: { option: Option; chosen: boolean }) {
  const id = useId();
  return (
    <div
      className={`flex items-start gap-3 rounded-md px-4 py-3 hover:bg-wash ${chosen ? "bg-well" : ""} ${
        option.disabled ? "opacity-50" : ""
      }`}
    >
      <RadixRadioGroup.Item
        id={id}
        value={option.value}
        disabled={option.disabled}
        className={`mt-px flex size-5 shrink-0 items-center justify-center rounded-full bg-[color-mix(in_oklab,var(--color-ink)_14%,var(--color-sheet))] data-[state=checked]:bg-[var(--color-splash)] ${ring}`}
      >
        <RadixRadioGroup.Indicator className="size-2 rounded-full bg-primary-content" />
      </RadixRadioGroup.Item>
      <label htmlFor={id} className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5">
        <span className="text-ui font-medium text-ink">{option.label}</span>
        {option.hint ? <span className="text-ui text-ink-muted">{option.hint}</span> : null}
      </label>
    </div>
  );
}
