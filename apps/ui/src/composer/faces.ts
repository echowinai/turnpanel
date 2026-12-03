/**
 * Composer control faces (design.md § Components → Composer): every control
 * in the composer's input row (the desktop controls row and the phone
 * form's one row) is drawn from these, so they share one height, one
 * corner, one press and one disabled look.
 *
 * - 36px on a pointer device, 44px under a coarse pointer (the touch floor),
 *   whether the control is an icon square or a labelled chip.
 * - Ghost is the resting face (wash hover); `open` is a control whose menu
 *   is showing; `live` is an open mic; `warn` is a setting that needs the
 *   person. Send is the ONE flat primary.
 * - Disabled is the same everywhere: a ghost fades to half and stops
 *   answering hover; the primary slot (Send, or the voice control standing
 *   in for it) turns to a well with subtle ink, so "not yet" never reads as
 *   a faded primary.
 *
 * Owned here because the row's controls live in several files and a class string typed in each drifts.
 * Pass a state to a face; never append a second same-property class to one
 * (Tailwind resolves that by stylesheet order, not string order).
 */

/** Geometry, press and disabled behaviour shared by every row control. */
const CONTROL =
  "relative inline-flex h-9 items-center justify-center rounded-sm transition-[color,background-color,transform] duration-[140ms] active:scale-[.97] disabled:cursor-not-allowed pointer-coarse:h-11";

/** An icon-only control: square at the row height. */
const SQUARE = "w-9 shrink-0 pointer-coarse:w-11";

/** Ink and fill per state. Hover is `wash` and only while the control can act. */
export const COMPOSER_TONE = {
  rest: "text-ink-muted enabled:hover:bg-wash enabled:hover:text-ink disabled:opacity-50",
  open: "bg-wash text-ink disabled:opacity-50",
  live: "bg-primary text-primary-content disabled:opacity-50",
  /** A setting that needs the person (autonomy off): a warning tint, never coral. */
  warn: "bg-warning/15 enabled:hover:bg-warning/25 disabled:opacity-50",
} as const;

export type ComposerControlState = keyof typeof COMPOSER_TONE;

/** An icon square in the given state. */
export const composerIconButton = (state: ComposerControlState = "rest"): string =>
  `${CONTROL} ${SQUARE} ${COMPOSER_TONE[state]}`;

export const COMPOSER_ICON_BUTTON = composerIconButton("rest");
export const COMPOSER_ICON_BUTTON_LIVE = composerIconButton("live");

/** The flat primary: Send, and the voice control that takes its slot. */
export const COMPOSER_SEND_BUTTON = `${CONTROL} ${SQUARE} bg-primary text-primary-content enabled:hover:bg-[color-mix(in_oklab,var(--color-primary)_88%,black)] disabled:bg-well disabled:text-ink-subtle`;

/**
 * Add to an icon square whose label appears once the composer is wide
 * (Report): from 640px of COMPOSER width (not window width,
 * since fullscreen can place the composer in a narrow pane) it becomes
 * icon + label at the same height. The label's type is the row's one label
 * type, so every labelled control in the row reads alike.
 */
export const COMPOSER_LABEL_AT_WIDE =
  "text-ui font-medium @min-[640px]/composer:w-auto @min-[640px]/composer:pointer-coarse:w-auto @min-[640px]/composer:gap-2 @min-[640px]/composer:px-3";

/**
 * The same, for a label the row can only afford once the composer is roomy
 * (900px): the working-folder chip on a coding-tool job, whose name is the
 * longest label in the row. Below that it stays an icon square with the
 * folder in its tooltip, so the row never overflows and scrolls.
 */
export const COMPOSER_LABEL_AT_ROOMY =
  "text-ui font-medium @min-[900px]/composer:w-auto @min-[900px]/composer:pointer-coarse:w-auto @min-[900px]/composer:gap-2 @min-[900px]/composer:px-3";

/**
 * The model chip: a square at a narrow composer, and from 640px a labelled
 * chip that may shrink (down to the square, never below the touch floor) so
 * a long model name truncates instead of pushing Send off the row.
 */
export const COMPOSER_MODEL_CHIP = `${CONTROL} w-9 min-w-9 shrink pointer-coarse:w-11 pointer-coarse:min-w-11 ${COMPOSER_TONE.rest} ${COMPOSER_LABEL_AT_WIDE} @min-[640px]/composer:max-w-[16rem] @min-[640px]/composer:justify-start`;

/**
 * A read-only status in the row (a helper job's inherited scope): the same
 * box as a control, so it lines up with them, with nothing to hover or press.
 */
export const COMPOSER_STATUS = `inline-flex h-9 shrink-0 items-center justify-center gap-2 rounded px-3 text-ui font-medium text-ink-muted pointer-coarse:h-11`;

/**
 * Add to a small in-chip action (a pending attachment's remove, retry or
 * expand). On a pointer device the action keeps its compact look; under a
 * coarse pointer it becomes a real 44px box around the same glyph, never a
 * hit area that spills onto a neighbour or past a scrolling row's clip.
 * Callers lay the chip out so these boxes sit side by side without overlap.
 */
export const COMPOSER_COARSE_TARGET =
  "pointer-coarse:inline-flex pointer-coarse:size-11 pointer-coarse:shrink-0 pointer-coarse:items-center pointer-coarse:justify-center pointer-coarse:rounded-sm pointer-coarse:p-0";
