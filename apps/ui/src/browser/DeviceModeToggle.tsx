import { ComputerDesktopIcon, DevicePhoneMobileIcon } from "@heroicons/react/24/outline";

const MODES = [
  ["mobile", DevicePhoneMobileIcon, "Mobile"],
  ["desktop", ComputerDesktopIcon, "Desktop"],
] as const;

const segment = (on: boolean) =>
  `inline-flex h-7 min-w-0 flex-1 items-center justify-center gap-2 rounded-full px-3 text-ui font-medium transition-[background-color,color] duration-150 disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 ${
    on ? "bg-sheet text-ink" : "text-ink-muted hover:text-ink"
  }`;

/**
 * The watched tab's device mode (v1's device toggle). The value always comes from the live state, so a
 * change by the agent, the page or another viewer shows here at once. Switching needs control, which it takes
 * when nobody has it, like the rest of the chrome.
 */
export function DeviceModeToggle({
  mode,
  onChange,
  disabled = false,
  disabledReason,
  className = "",
}: {
  mode: "mobile" | "desktop";
  onChange(mode: "mobile" | "desktop"): void;
  disabled?: boolean;
  /** Why the view can't be changed now (someone else has control, a job is working). */
  disabledReason?: string | undefined;
  className?: string;
}) {
  return (
    <fieldset
      aria-label="Browser device view"
      data-browser-device-toggle=""
      title={disabled ? (disabledReason ?? "Take control to change the view") : undefined}
      className={`m-0 inline-flex min-w-0 shrink-0 items-center gap-1 rounded-full border-0 bg-well p-1 ${className}`}
    >
      {MODES.map(([value, Icon, label]) => {
        const selected = mode === value;
        return (
          <button
            key={value}
            type="button"
            disabled={disabled}
            onClick={() => {
              if (!selected) onChange(value);
            }}
            aria-pressed={selected}
            aria-label={`${label} browser view`}
            className={segment(selected)}
          >
            <Icon className="size-4 shrink-0" aria-hidden="true" />
            <span className="truncate">{label}</span>
          </button>
        );
      })}
    </fieldset>
  );
}
