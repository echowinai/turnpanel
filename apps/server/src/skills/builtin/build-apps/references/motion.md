# Motion

Part of the `build-apps` skill. Motion explains a change: where something came from, where it went, what just happened. If the screen is as clear without it, leave it out. No library is needed; CSS transitions on `opacity` and `transform` cover every case here.

## The rules (unchanged from the skill)

- Animate `opacity` and `transform` only. Never `width`, `height`, `top`, `left`, margins or `filter: blur`: they stutter and push layout around.
- Only when state changes. Nothing loops, pulses, floats, shimmers or bounces (the base skeleton's quiet pulse while loading is the one exception, and it stops for reduced motion).
- Durations and easing come from the tokens: `--tp-motion-fast` (140ms) for feedback (hover, press, a toggle), `--tp-motion-base` (240ms) for things that enter, leave or move, `--tp-motion-slow` (420ms) at most for a large layout change. Always `--tp-motion-easeOut`. No springs and no overshoot.
- Honour `prefers-reduced-motion`: under `reduce`, drop the movement (keep at most an opacity change) so the state still changes at once.
- Feedback starts on the input: never delay a response so an animation can play first.

## When to animate

| Change | Motion | Notes |
|---|---|---|
| A row is added | It fades in and rises 4 to 8px, at `base` | Only the new row; the others stay still. Key rows by id so React keeps the others in place |
| A row is removed | It fades out at `fast`, then is removed; the rows below close the gap | Keep it mounted for the exit (a `leaving` flag), then drop it. Pair with undo (`states.md`) |
| A list is reordered or sorted | Rows slide from their old place to their new one (FLIP: measure, apply the old offset as `transform`, transition it to zero) | Only when one row moves because of the person's action; a full resort can just change |
| Expand and collapse | The revealed content fades in and moves down a few pixels; a disclosure chevron rotates | `details` works with no motion at all; don't animate `height` |
| Optimistic update | The control changes at once (checkbox, count); a value that changed may cross-fade | If the write fails, it goes back and the error says why |
| A value changes (a total) | A short cross-fade, or nothing | Never a counting-up animation on load |
| Menus, popovers, dialogs | Fade in and move 4px from where they open, at `fast`; leave faster than they came | Native `<dialog>` with a `::backdrop` in tone, no blur |
| Page load | Nothing, or at most one short fade of the main content | Never every card flying in from a different side |

## Patterns

```css
/* A row that just arrived (add the class on insert, remove it after the animation or leave it). */
.is-new { animation: row-in var(--tp-motion-base) var(--tp-motion-easeOut); }
@keyframes row-in { from { opacity: 0; transform: translateY(6px); } }

/* A row on its way out: keep it mounted for one transition, then remove it from state. */
.is-leaving { opacity: 0; transform: translateY(-4px); transition: opacity var(--tp-motion-fast) var(--tp-motion-easeOut), transform var(--tp-motion-fast) var(--tp-motion-easeOut); }

/* A disclosure's content. */
details[open] > :not(summary) { animation: reveal var(--tp-motion-base) var(--tp-motion-easeOut); }
@keyframes reveal { from { opacity: 0; transform: translateY(-4px); } }

@media (prefers-reduced-motion: reduce) {
  .is-new, details[open] > :not(summary) { animation: none; }
  .is-leaving { transform: none; transition: none; }
}
```

Animate on the person's change, not on every refresh: a row that a `db.changed` refresh brings back unchanged must not animate again. Mark a row new when your own write created it (or when its id was not in the previous answer), not on every render.
