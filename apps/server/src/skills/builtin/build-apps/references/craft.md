# Craft: details and the generic look

Part of the `build-apps` skill. Use the checklist while you build and again on the screenshots (`review.md`). `apps.test` reports some of it: `placeholder-copy` for lorem ipsum, and for visual anchors `emoji-only-control`, `several-emoji`, `emoji-in-error`, `icon-size` and `icon-colour` (the rules are under "Visual anchors" in `SKILL.md`).

## Attention to detail

**Spacing and alignment**

- Every margin, padding and gap is a `--tp-space-*` step. Equal things get equal space: every row in a list one height, every card in a row one padding.
- Space shows grouping: smaller inside a group (8) than between groups (24), and sections further apart still (48). A label sits closer to what it labels than to the thing above it.
- Things line up on few edges: text starts on one line, icons sit in one column of one width, numbers right-align in one column. Nothing is nudged with a stray margin or `translate`.
- Consistent vertical rhythm: headings, lists and paragraphs keep the base's spacing; don't add one-off margins to make something "look right", fix the grouping instead.

**Visual anchors**

- Every main object, section, nav item, status and empty state has an anchor beside its words: an icon from the built-in set or, where it fits, an emoji. A screen of plain text rows and headings is slower to scan than it needs to be.
- One kind per role: if categories are emoji, all of them are; actions and nav are icons. One emoji per item or heading, at the start.
- One icon per role, the same everywhere it means that thing (`receipt` is an expense on every screen), at one size per role from 16, 20 and 24, in one column, in `currentColor`.
- Icons beside words are `aria-hidden`; icon-only buttons have an `aria-label` and a `title`; an emoji never carries meaning alone.
- Tiles for categories use one tint per category, the same everywhere, 7 to 12 percent of a token.

**Hierarchy**

- One `h1` per screen, naming the context ("October 2026", "Habits"), never a greeting. `h2` for sections, in order.
- One focal point: the thing the person came for is the largest or strongest element; everything else steps down in size, weight or tone (`ink`, then `ink-muted`, then `ink-subtle`).
- Hierarchy comes from size, tone and space, not from boxes, colours or bold everywhere.

**Text**

- Long text truncates or wraps on purpose: one-line titles get `min-width: 0` on their flex parent and `text-overflow: ellipsis`, with the full text in `title` or the details view; user text that may have no spaces gets `overflow-wrap: anywhere`. Labels and buttons never wrap mid-word; a number and its unit never split across lines (`white-space: nowrap`).
- Copy is specific to this app: its nouns, its verbs. Buttons say what happens ("Add habit", "Approve expense"), not "Submit" or "OK". No exclamation marks, no "Oops", no hype ("seamless", "powerful", "magic"), no trailing period on labels, buttons and headings.
- Plurals are right: "1 habit", "2 habits", "No habits"; never "1 habit(s)". Write a small helper and use it everywhere.
- Realistic sample content: plausible names (fictional), amounts, dates and lengths, including a long one and a short one. No lorem ipsum, no "Item 1", "Test", "Foo", "$123,456" or "[X]".

**Numbers and dates**

- Numbers use tabular figures (`font-variant-numeric: tabular-nums`, already on `table` and `tp-stat`) and right-align in columns. One format per screen: if one amount is "$1,240.50" the next is not "$980". Format with `Intl.NumberFormat` (currency, percent, compact for large counts).
- Dates are relative when recency matters ("2 hours ago", "Yesterday", with `Intl.RelativeTimeFormat`) and absolute when the exact day matters ("3 Nov", "3 Nov 2025" for another year, with `Intl.DateTimeFormat`). Put the other form in a `title` on a `<time dateTime=...>`, so both are one hover away. Store dates as ISO strings in UTC.
- A change says what it compares to: "+12% vs last month", "3 fewer than last week".

**Interaction states**

- Every control has hover (`wash`), focus (the base focus ring, never removed), active (the base press) and disabled (with a reason nearby) states. Check custom controls get all four.
- Keyboard flow: Tab order follows reading order, Enter submits forms, Escape cancels an edit or closes a menu, focus moves somewhere sensible after an action (back to the input after adding, to the next row after deleting) and never gets lost on a removed element.
- Clickable things look clickable and nothing else does. A row that opens details is a `button` or `a` covering the row, not a `div` with `onClick`.

**Touch at 390px**

- Targets at least 44px with at least 8px between neighbours; the primary action within thumb reach (near the content it acts on, not stranded in a top corner).
- Secondary actions that show on hover are always visible on touch (`@media (hover: none)`).
- Inputs use the right `type` and `inputmode` (`number`, `decimal`, `email`, `search`, `date`) so the phone shows the right keyboard.
- Nothing depends on hover alone, and no layout needs sideways scrolling: a wide table becomes a list of rows on a phone, or scrolls inside its own container.

**Obsidian (dark) and Luminous Pearl (light)**

- Check every screenshot in Obsidian dark first (the default) and Luminous Pearl light: obsidian layers (`rail` → `frame` → `sheet` → `well`) stay crisp and distinct, `1px` `--tp-color-line` hairlines read cleanly without glare, tints made with `color-mix` stay subtle (10–14%), status colours stay readable as text (use `-deep` and `-ink` variants), SVG art uses token colours or `currentColor`, and no image has a white box around it.

## The generic, AI-made look (avoid)

These make an app look generated. Each line names the pattern and what to do instead.

- **Identical card grids for everything**: every piece of content in the same-size `tp-card`, three across. Use a list for things people act on, a table for things they compare, one card where grouping helps, and vary sizes by importance.
- **Decorative stat tiles**: a row of numbers that mean nothing on their own ("42 Total items", "100% Uptime"). Keep only figures that answer the job, each with a label that says what it counts and what it compares to.
- **A centred hero in a tool**: a big centred title, a tagline and a button above the real content. A tool opens on its content; the heading is left-aligned and small enough to leave room for the work.
- **Greeting headlines**: "Welcome back, Sam!". The heading names the context; the person's name, if it is useful, is quiet meta.
- **Badges and chips everywhere**: a chip on every row, "New" and "Pro" pills, status shown three ways. One status mark per row, only where the status matters; quiet text for counts.
- **Random or inconsistent icons**: a different icon for the same thing on two screens, icons in three sizes and two styles, an icon that says nothing about its item (a sparkle on every card, a generic box on every row). Use the built-in set, one icon per meaning, one size per role, so each anchor identifies its object.
- **Emoji confetti**: several emoji in a heading or a button, emoji sprinkled through sentences, a different emoji for the same category on each row, emoji and icons mixed for the same role, an emoji in an error. One emoji per item or heading, consistent per category, beside its words.
- **No anchors at all**: a wall of words, every row and heading plain text, nothing to find at a glance. Give objects, sections, nav, states and empty states an icon or emoji anchor (`SKILL.md`, "Visual anchors").
- **Filler copy**: a subtitle that restates the title ("Track your habits and build better routines"), instructions nobody needs, marketing lines inside a tool. One sentence when the screen needs explaining, otherwise none.
- **Every section boxed**: a card around the header, a card around the form, a card around the list. Tone and space separate sections; one level of containment at most, only where it groups.
- **Template layout**: a layout that would fit any app if you swapped the name. Let the direction decide the layout, the focal point and the nouns.
- **Rainbow colour**: a different colour per category, coloured headings, saturated fills. Colour is small and functional: the one primary button, a status dot or chip, one accent in a chart for the series that matters, the rest in neutral tones.
- **Fake charts**: a sparkline in every stat, a chart drawn from made-up noise, a chart where a number would do. One main chart from the app's real data, or none.
- **Decorative motion**: things that pulse, float, shimmer or bounce, every card flying in on load. Motion only explains a change (`motion.md`).
- **Over-styled controls**: pill-shaped everything, outline buttons, custom checkboxes. The base controls already look right.

The template check: if you put another app's name on this screen, would it still fit? If yes, push harder on the nouns, the focal point and the layout from your direction.
