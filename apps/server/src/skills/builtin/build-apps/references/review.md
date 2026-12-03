# Review and refine before install

Part of the `build-apps` skill. Passing `apps.test` means the app works and obeys the laws; it doesn't mean it is good. Before `apps.install`, look at the result the way an exacting designer would, then fix what you find.

## The loop

1. **Run `apps.test` with `theme: "both"`** and open all four screenshots with `files.read` (`/space/apps/<appId>/.test/light-390.png`, `light-1280.png`, `dark-390.png`, `dark-1280.png`). Fix every blocking finding and every style finding first.
2. **Look at the populated state.** Seed `db/*.sql` with realistic rows so the screenshots show a real day of use. Use `steps` to reach the other states you planned (add a row, open a details view, filter to nothing, trigger a failing tool) and look at those too.
3. **Write down the top issues.** Go through the checklist below and list every problem you see, most visible first: hierarchy and layout, then spacing and alignment, then copy and formats, then states, then polish.
4. **One refinement pass.** Fix the top three to five issues across the whole screen, not one corner. Then run `apps.test` again and look again.
5. **Repeat while a pass still finds something visible**, usually one or two passes. Stop when the screenshots hold up against the checklist; don't change a good screen just to change it.
6. Then `apps.install`, and say in your answer what you checked and anything you chose to leave.

## What to look for

**At 390px (a phone)**

- The focal point is in the first screenful, under a short heading; nothing important is pushed below a tall header or a stack of stats.
- One column, in order of importance. Controls that sat side by side wrap cleanly; nothing scrolls sideways; no label or number wraps mid-word.
- Targets are thumb-sized with space between them; the primary action is near what it acts on; hover-only actions are visible.
- Long titles truncate cleanly; rows keep one height; meta lines don't collide.
- Content keeps its padding from the edge; no element is cut off.

**At 1280px (a laptop)**

- The page uses the width deliberately: a list stays at a readable measure, a dashboard spreads into a composed grid, a list and its details sit side by side. No single narrow column floating in empty space, and no prose stretched across the screen.
- The grid has a lead: one larger element, neighbours of different kinds, one shared gap and padding. Not a row of identical tiles.
- Empty bands: no large blank area between the heading and the content, or under a short list in a tall card.
- Alignment: left edges of the heading, controls and list line up; numbers right-align in one column.

**In light and in dark**

- The screen at rest is mostly sheet, tone and ink, with colour only on the primary action, on states and on category tiles.
- Icons and emoji read in both themes: icons follow the text colour, tiles stay subtle tints, emoji don't sit on a box of their own.
- Tints and tones stay subtle in dark; status text stays readable; no hard-coded colour shows up as a light box on a dark page; SVGs and the icon read on both.
- Contrast holds on every surface (the lint checks text; also look at icons and chart marks).

## Self-review checklist

Answer each with yes, or fix it.

**Direction**

- [ ] The main screen answers the job in the direction, with the focal point the eye lands on first.
- [ ] The headings, buttons and empty states use this app's own nouns; another app's name wouldn't fit.

**States and flows**

- [ ] First run, loading, populated, long content, filtered to nothing, error with retry are all designed (and the ones that need a tool, offline or permission, where they apply).
- [ ] Create, edit, delete (with undo or a named confirmation) and details are all there; search, filter and sort once lists grow.
- [ ] Every action gives quiet feedback where it happened.

**Details** (`craft.md`)

- [ ] Space from the scale, equal things equal, groups read as groups, edges line up.
- [ ] One `h1`, clear hierarchy, nothing boxed for no reason.
- [ ] Truncation and wrapping are deliberate; plurals are right; numbers are tabular, aligned and in one format; dates are relative or absolute on purpose, with the other in a title.
- [ ] Realistic content, no filler copy, no generic patterns from the avoid list.
- [ ] Objects, sections, nav, statuses and empty states have a visual anchor; icons are one style and one size per role in `currentColor`, emoji are one per item and consistent per category, never alone and never in errors, and the two aren't mixed for one role.
- [ ] Hover, focus, active and disabled states; keyboard flow; Enter and Escape work.

**Laws** (unchanged, the lint checks most)

- [ ] Tokens only, flat, one level of containment, one primary action, colour never alone.
- [ ] No horizontal overflow, text at least 12px, targets at least 44px on touch, contrast holds, every control named.
- [ ] Updates in place without flicker: refreshes keep focus, scroll and typed text; no skeleton after the first load.
- [ ] Motion only on state changes, `opacity` and `transform` only, reduced motion honoured.
