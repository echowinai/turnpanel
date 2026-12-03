# Design direction and patterns by app type

Part of the `build-apps` skill. Read it before the first line of `main.jsx`: most of an app's quality is decided before any code.

## The direction (write it before you build)

Write these six short lines in your own notes (not on screen). Derive every line from what the person asked for and what the app is for, never from a template or from the last app you built.

1. **Who and when.** Who opens it, how often, on what (a phone between meetings, a laptop at month end). "A team lead, once a week, on a laptop" leads to a different screen than "anyone, many times a day, on a phone".
2. **The job.** The one thing they come to do, as a verb phrase: "log today's habits in under five seconds", "see who spent what this month and what still needs approval".
3. **Objects.** The nouns the app holds (habit, check-in; expense, person, category) and the few facts about each that matter on screen.
4. **Actions.** What people do to each object, most frequent first (tick, add, edit, delete, approve, filter). The most frequent action gets the shortest path and the primary button; rare ones go behind a row's menu or a details view.
5. **The focal point.** The one thing the eye should land on first on the main screen (today's list, this month's total against budget). Everything else is quieter.
6. **Screens and states.** The views you need (main, details, edit, settings) and for each the states from `states.md`: first run, loading, populated, long content, error, and any offline, permission or destructive flow.

Then pick the layout that serves the job, using the patterns below. A layout that would fit any other app if you swapped the name is a template; push it until it fits this one: its own nouns in the headings and buttons, its own units and formats, its own focal point.

Seed the scratch database (`db/*.sql`) with realistic sample rows for the populated state, the same kind of content the person will have: plausible names, amounts and dates, a few long titles, at least one row in every status. Screenshots of an empty page tell you nothing about the populated design, and `apps.test` builds its database from those files. Keep real people out of it (fictional names only), and make sure the app still works and reads well when the tables are empty (the first run a person will see).

## Patterns by app type

### List or CRUD tool (tasks, habits, contacts, inventory)

- The list is the page. A short header (title, one summary in words such as "3 of 5 done today"), the add control right above or below the list, then the rows. No card around a single list.
- Add in place: one input with a submit button, Enter to submit, focus stays in the input after adding so several items go in quickly. Extra fields appear only when they are needed (a `details` disclosure or a details view), not as a wall of inputs.
- Each row: a leading anchor (the item's emoji or its category's icon tile, one column of one width), the main text (truncated with the full text on hover or in details), at most one meta line (when, who, how much, with a 16px icon where it helps), one trailing control (an icon button with a name). Secondary actions (edit, delete) show on hover and focus, and always on touch.
- Edit in place (the row becomes a field, Enter saves, Escape cancels) or in a details view for objects with several fields.
- Delete with undo (see `states.md`), or a confirmation that names what is lost for things that cannot be brought back.
- When the list can grow past about 15 rows: a search field, a `tp-segmented` filter for the two or three states people switch between (All, Open, Done), and a sort that matches the job (newest first, due soonest). Show the count of what the filter leaves ("12 of 40").
- Group by something meaningful (Today, This week, Later; or by category) with a `tp-label` per group, rather than one undifferentiated column. A category label carries the same emoji or icon as its rows.
- The empty list is a `lg` tile with the object's icon or emoji, one sentence and the add action. Example: a habit tracker gives each habit an emoji people pick ("🏃 Morning run", "📚 Read 20 pages"), shows the streak as `flame` and a count, and ticks with a check button named "Mark Morning run done today".

### Dashboard (expenses, metrics, a team's status)

- Lead with the answer. The first thing on the page is the one number or sentence the person came for ("$12,480 spent in October, 82% of budget"), large, with what it compares to ("$1,240 more than September").
- Then a few supporting stats (two to four `tp-stat`), each a real figure with a label that says what it counts and, where it helps, a change with its reference ("+3 vs last week"). A stat that means nothing on its own ("Total items: 42") is decoration: drop it.
- One main chart, clearly the largest thing, of the type the data asks for: a trend is a line, a comparison is bars, a share is one stacked bar or a ranked list with thin bars, a goal is a `meter` or `progress`. Everything else that shows data is smaller and of a different kind (a ranked list, a short table), never a second chart of the same size.
- Then the detail people act on: the table of recent items, what needs approval, what is over budget.
- Anchor each section heading and each stat with one icon (`wallet` for spend, `receipt` for expenses, `users` for people, `warning` for over budget), and each category with a tinted `tp-icon-tile` or an emoji ("✈️ Travel", "🍽️ Meals"), the same in the chart's legend, the ranked list and the table. People are `tp-avatar` initials.
- **Bento layouts within our rules.** A dashboard grid is one composition, not a row of identical tiles. Vary the spans (one wide tile for the main chart, compact tiles for stats, a tall tile for a list) with `grid-column: span 2` in your own CSS at wide widths; neighbours differ in kind (a number next to a chart next to a list); all tiles share one radius, one padding and one gap from the space scale. Stay flat and one level deep: tiles are `tp-card` on the sheet, nothing inside a tile is boxed again, no shadows, no gradients, no borders around tiles. At 390px the grid becomes one column in order of importance, the main answer first.
- Every figure uses one format (same currency symbol, same decimals, tabular and right-aligned in tables). Periods are explicit ("October 2026", "Last 30 days") and switchable with a `tp-segmented` control when people compare periods.

### Detail or editor view (one record, a document, a note)

- The object's name is the heading, led by its emoji or icon tile; its key facts sit right under it as quiet meta (status chip, owner as an avatar and name, last changed "2 hours ago" with a `clock` icon).
- Fields people edit often are editable where they are shown. Saving is automatic with a quiet "Saved" status, or explicit with one primary Save and a visible unsaved-changes state; never both.
- Long text gets a comfortable measure (the base caps it near 72 characters) and a `textarea` that grows with its content.
- A way back (a ghost "Back to list" button or link) at the top on a phone; on wide screens the list and the details can sit side by side (list about a third, details the rest).
- Destructive actions (delete the record) sit at the end, away from Save, as `tp-danger`, with a confirmation that names what is lost.

### Settings

- Group settings under short `h2` headings in the order people need them, most used first, each with one icon (`bell` for notifications, `users` for sharing, `lock` for privacy). Each setting: a label, the control, and one line of help only when the label is not enough.
- Toggles and choices apply at once with a quiet confirmation; free-text settings save on blur or with one Save per group. Never a single Save button at the bottom of a long page.
- Dangerous settings (reset, delete all data) go in their own last group with `tp-danger` buttons and a confirmation that names what is lost.
- No card around every setting; tone and spacing group them.

### Wizard or onboarding (set up a budget, first-run setup)

- Only when the task really has steps that depend on each other. Otherwise one form.
- Show where the person is ("Step 2 of 3") and what each step is called; keep each step to one decision. Each step can open with a `lg` tile holding its icon or an emoji, and choices of a kind (a goal, a category, a mood) can be emoji picks with words under them.
- Back and Next in the same place on every step; Next is the primary action and is disabled with a reason until the step is complete; answers survive going back.
- Sensible defaults so most people can just continue; a way to skip optional steps.
- The last step says what will happen, and the finish leads straight into the populated app (or its first-run empty state with the next action), never to a blank page.
- First run in a normal app is not a wizard: it is the empty state with one clear first action and, if it helps, a way to load example data.
