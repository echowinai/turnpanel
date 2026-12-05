---
name: build-apps
description: How to build a TurnPanel app that looks and behaves like TurnPanel and comes out as a complete, polished product. The design direction to set before coding, every state and flow to build, the design language with the tokens and classes every app already has, visual anchors with the built-in icon set and emoji, layout, accessibility rules, the review and refinement loop before install, and a working example. Read it before apps.create or apps.write, and again when apps.test reports findings.
triggers: build an app, make an app, create an app, apps.create, apps.write, app design, app styling, app ux, polish an app, dashboard app
---

# Building apps

An app is a small React app in `/space/apps/<appId>/` (`manifest.json`, `main.jsx`, optional `style.css`, `db/*.sql`). Create it with `apps.create`, edit with `apps.write` (or your own file tools), check with `apps.test` (screenshots at 390px and 1280px, light and dark), then `apps.install`.

The look is TurnPanel's **Prism Substrate**: neutral black-and-gray **Obsidian** (default) paired with **Luminous Pearl** in light mode, a calm, high-craft instrument accented by TurnPanel's iridescent mark. **Plain semantic HTML already looks right.** Every app page gets the design tokens and a base stylesheet before your CSS. Your job is mostly structure and content, not styling. Write little or no CSS. Also read the `prism-ui` skill (`/space/skills/prism-ui/SKILL.md`) whenever you are shaping visual hierarchy, dashboards, or custom layouts.

## How to build an app

Work in this order. Each step has a short reference beside this file; read the ones the app needs.

1. **Set the direction before any code** ([references/product.md](references/product.md)). Write down who uses the app and when, the one job it does, its objects and actions (most frequent first), the focal point of the main screen, and the screens and states it needs. Take the layout from that and from the pattern for its type (list tool, dashboard, detail or editor, settings, wizard), not from a template or the last app you built.
2. **Seed realistic data** in `db/*.sql` (fictional but plausible names, amounts, dates, a long title, every status) so the populated screen can be judged, and keep the empty first run working.
3. **Build every state and flow** ([references/states.md](references/states.md)): first run and empty, loading, populated, long content, error and retry, offline or permission denied where they apply, destructive with undo or a named confirmation, success feedback; create, edit, delete and details, plus search, filter and sort once a list grows.
4. **Finish the details** ([references/craft.md](references/craft.md)): spacing and alignment, one focal point, truncation, numbers and dates, plurals, hover, focus, active and disabled states, keyboard flow, touch at 390px and dark mode, and none of the generic patterns that make an app look generated. Animate only what explains a change ([references/motion.md](references/motion.md)).
5. **Test, review, refine** ([references/review.md](references/review.md)): `apps.test` with `theme: "both"`, open all four screenshots and fix every finding; then review them against the checklist and do at least one focused refinement pass on the top issues, and test again.
6. **Install** with `apps.install` once the screenshots hold up, and say what you checked.

## The rules

1. **Use semantic HTML first**: `main`, `h1`, `h2`, `p`, `ul`, `table`, `label`, `input`, `select`, `textarea`, `button`, `details`. They are already styled. Do not restyle them.
2. **Use tokens, never literals.** Colours, fonts, spacing, radii and type sizes come from `var(--tp-...)`. No hex, `rgb()`, `hsl()`, `oklch()` or colour names; no `font-family` other than `var(--tp-font-*)`; no Google Fonts or any network request (the page cannot reach the network).
3. **Optical craft, never noisy decoration.** Surfaces separate by tone (`sheet`, `well`, `wash`) with crisp `1px solid var(--tp-color-line)` hairlines and a subtle `1px` top specular edge (`var(--tp-prism-line)`, already built into `.tp-card`). Never write custom gradients or heavy drop shadows: let the base tokens (`--tp-prism-btn`, `--tp-prism-line`) do the work, and never put a one-sided bar down the left edge of a rounded card.
4. **Obsidian (dark) and Luminous Pearl (light) come for free** because every token switches automatically. Never write `@media (prefers-color-scheme)` or a dark palette of your own.
5. **One prismatic primary action per screen** (`button[type="submit"]`, `data-primary`, or `tp-primary`, automatically styled with `var(--tp-prism-btn)`). Everything else is neutral glass, `tp-tonal` or `tp-ghost`.
6. **Colour is small, icon-native, and functional.** A screen at rest is obsidian (or pearl), hairline and ink. Colour carries operational meaning: Aurora Cyan (`accent`) = live/healthy, Sky Prism (`sky`) = active/info, Periwinkle (`indigo`) = reasoning/skills, Champagne-Peach (`warning`) = needs a person/approval, Coral Rose (`error`) = errors/destructive. Never flood large surfaces with saturated colour.
7. **Never rely on colour alone**: pair a status colour with words ("Late", "Done").
8. **One level of containment.** A `tp-card` on the page, never a card inside a card, never a card around a single control or around every section.
9. **Sentence case** for headings, labels and buttons. No ALL CAPS.
10. **Copy is short.** A screen explains itself in one sentence. Say what happened, not "Oops".
11. **Make it modern.** It should look like a well-made app from this year, not a form from a decade ago. Give the content the space (the app fills the page, with no header bar of its own unless it needs a title). Keep chrome small: icon buttons with an `aria-label` and a `title`, secondary actions shown on hover or focus (and always on touch). Let people act on the thing in place (edit a row where it is, not on another screen). Prefer fewer, larger elements, generous spacing and one clear heading; no bevels, boxed panels around everything, dense grids of inputs or dialogs on dialogs. When in doubt, remove a border or a label and check it still reads.
12. **Update in place; never replace the page.** When data changes, only what changed may change on screen. A refresh never shows a skeleton again, never empties a list, never remounts a field, and keeps focus, scroll position and typed text. See "Updates without flicker".
13. **Build the whole product, not the happy path.** Every screen has its empty, loading, error and long-content states, every object people keep can be created, edited and deleted (with undo or a confirmation that names what is lost), and every action gives quiet feedback where it happened. See "States".
14. **Fit the app to its job.** The layout, the focal point and the words come from the direction, with realistic content; none of the generic patterns under "Craft" (identical card grids, decorative stats, centred heroes, random icons or emoji confetti, filler copy, boxes around everything).
15. **Look before you ship.** Review the screenshots at 390px and 1280px in light and dark, and refine at least once before `apps.install`.
16. **Anchor with visuals.** Every main object, section, nav item, status and empty state has a visual anchor beside its words: an icon from the built-in set, or an emoji where it fits the app's tone and content, so people find their way at a glance. One kind per role, one per item, never the only carrier of meaning. See "Visual anchors".

## Tokens

All are CSS custom properties on `:root`; light and dark are handled inside each one.

| Group | Tokens | Use |
|---|---|---|
| Surfaces | `--tp-color-sheet` page (`#ffffff` / `#181818`), `--tp-color-well` inputs, cards, code (`#f5f7fd` / `#242424`), `--tp-color-wash` hover, `--tp-color-frame`, `--tp-color-rail`, `--tp-color-line` | OLED-tuned black-and-gray Obsidian depth in dark, Luminous Pearl in light. Hover is always `wash`. |
| Text | `--tp-color-ink`, `-ink-muted`, `-ink-subtle` | Primary, secondary, meta and placeholders (all pass 4.5:1 in both themes) |
| Action & Prism | `--tp-prism-btn` primary CTA fill with `--tp-color-primary-content` text, `--tp-color-primary` solid accent, `--tp-color-primary-ink` links and tonal text, `--tp-prism-line` 1px specular sheen | One prismatic primary CTA per screen; quiet glass elsewhere |
| Status | `--tp-color-accent` (+ `-accent-deep` as text) Aurora Cyan live/healthy, `--tp-color-sky` Sky Prism active/info, `--tp-color-indigo` Periwinkle reasoning/skills, `--tp-color-warning` (+ `-warning-ink`) Champagne-Peach approvals/needs you, `--tp-color-error` (+ `-error-ink`) Coral Rose errors/destructive, `--tp-color-nova` rare emphasis | Always use `-deep` / `-ink` variants when colour carries text on `sheet` or `well` |
| Tints | `color-mix(in oklab, var(--tp-color-accent) 12%, var(--tp-color-sheet))` | Backgrounds for a state: 7 to 12 percent |
| Space | `--tp-space-1` 4, `-2` 8, `-3` 12, `-4` 16, `-6` 24, `-8` 32, `-12` 48, `-16` 64 | 8 between related things, 12 inside a control, 16 compact card, 24 between groups and card padding, 48 between sections. No other values. |
| Radius | `--tp-radius-xs` 6, `-sm` 10, `-md` 14, `-lg` 20, `-xl` 28 | `sm` controls and rows, `md` cards, `lg` large panels. Nothing clickable under 10. `999px` for chips and dots. |
| Type | `--tp-text-h2` 25px page title, `-h3` 20px section, `-body` 15px, `-ui` 13px controls and labels, `-micro` 12px meta (never smaller) | `h1` is already page-title size |
| Fonts | `--tp-font-display` headings, `--tp-font-sans` text, `--tp-font-mono` numbers, ids, code, readouts | Mono is for real readouts, not for decoration |
| Motion | `--tp-motion-fast` 140ms, `-base` 240ms, `-slow` 420ms, `--tp-motion-easeOut` | Animate `opacity` and `transform` only, only when state changes, never as a loop. Honour `prefers-reduced-motion`. When and how: [references/motion.md](references/motion.md) |

## What the base stylesheet gives you

Styled with no classes: `main` (centred, max 64rem), `h1`-`h4`, `p`, `ul`, `ol`, `a`, `hr`, `code`, `pre`, `blockquote`, `table` (zebra on `well`, tabular numbers), `button` (neutral; `type="submit"` is primary), `input`, `select`, `textarea` (well fill, no border, focus ring), `label`, `fieldset`, `details`, `progress`, `meter`, `small`. Touch targets grow to 44px and field text to at least 16px on touch screens (smaller makes iOS zoom in on focus and leave the page loose sideways), and the page never bounces sideways.

Optional classes (shortcuts, never required):

| Class | For |
|---|---|
| `tp-stack` | Vertical flow with 16px gaps |
| `tp-row` | Wrapping row, 8px gaps. Inputs inside grow to fill |
| `tp-grow` | Child of a row or list that takes the remaining width |
| `tp-grid` | Responsive columns (one at 390px, several at 1280px) for cards and stats |
| `tp-card` | A group on the page: `well` fill, 14px radius, padding. One level only |
| `tp-label` | Small sentence-case group label above a list or card |
| `tp-list` | List of rows (`ul.tp-list > li`): 44px rows, hover wash, no lines. One idea per row: title, at most one detail line, one trailing control |
| `tp-stat` | A number readout: `<div class="tp-stat"><strong>42</strong><span>Open items</span></div>` |
| `tp-chip` with `data-tone="success\|warning\|error\|primary"` | Small status or tag pill |
| `tp-dot` with `data-tone` | 8px status dot, next to words |
| `tp-notice` with `data-tone="success\|warning\|error"` | Inline message (default is info) |
| `tp-empty` | Empty state: one sentence and the action that fills it |
| `tp-skeleton` | Placeholder bar while loading, same size as the loaded content |
| `tp-segmented` | Button group with `aria-pressed` for a view or filter switch |
| `tp-tonal`, `tp-ghost`, `tp-danger` on `button` | Second-emphasis, text-only and destructive buttons. `data-primary` or `tp-primary` makes any button primary |
| `tp-meta`, `tp-mono` | Quiet 12px text; monospace for ids, numbers, code |
| `tp-icon` | On an inline `svg` of your own (the SDK's `Icon` sets it): sits on the text's baseline, never shrinks. Buttons and links holding one lay it out beside the words |
| `tp-icon-button` on `button` | A square icon-only button (40px, 44px on touch). Needs an `aria-label` and a `title` |
| `tp-icon-tile` with `data-tone="primary\|success\|warning\|error\|sky\|indigo\|nova"`, `data-size="sm\|lg"` | A flat rounded tile with a 7 to 12 percent token tint, holding an icon or an emoji: categories, list leads, empty states (40px; `sm` 32, `lg` 56) |
| `tp-avatar` with `data-size="sm\|lg"` | A person: their photo (`img` inside) or initials in a circle (32px; `sm` 24, `lg` 40) |
| `tp-emoji` | An emoji in the system's emoji font, at the size of the text around it |
| `tp-surface-pane`, `tp-pane` | Unified Prism Substrate bento/single container and responsive 12-column tile (`data-layout="tiled\|single"`, `data-span="3..12"`) used by `<SurfacePane>` and `<Pane>` |
| `tp-metric`, `tp-chart`, `tp-datatable` | Unified styling for `<MetricCard>`, `<Chart>`, and `<DataTable>` |
| `tp-compare`, `tp-board`, `tp-calendar`, `tp-simulator`, `tp-forecast`, `tp-poll`, `tp-diff`, `tp-map` | Unified styling for the interactive Prism Substrate widgets exported by `@turnpanel/app-sdk/react` |

Your own CSS (`style.css`, imported from `main.jsx`) always wins over the base, so only add what the base lacks, using tokens:

```css
.score { font-family: var(--tp-font-mono); color: var(--tp-color-accent-deep); }
```

## Layout

- Design for **390px first**, then check 1280px. One column on a phone; use `tp-grid` or a wider `tp-row` to spread out on desktop. Nothing scrolls sideways: wrap, don't overflow; put wide tables in a `div` with `overflow-x: auto`. Never size anything in `vw`: `width: 100vw` is wider than the page (it counts the scrollbar and ignores the body's padding). A block is already full width; use `100%` if you must.
- Text measure stays near 72 characters (the base caps `p` and `li`). Do not stretch prose across 1280px.
- Space: 24px between groups, 48px between page sections, 8px between related controls. Content never touches the edge (the base gives `body` 24px padding; apps shown inline in a job get 16px).
- **Stable geometry**: loading shows a skeleton of the loaded shape; keep a line reserved for errors; data changes values, not box sizes. Do not let a list jump when an item is added.
- Targets are at least 44px on touch; icon-only buttons need `aria-label`.

## Components

- **Buttons**: label is a verb ("Add item", "Save"). Primary is flat `primary`; neutral `well`; ghost for tertiary; `tp-danger` for destructive and say what is lost. No outline-only buttons.
- **Inputs**: a visible `<label>` for every field (or `aria-label` for a single obvious field such as an "Add item" input), `well` fill, no border. Show errors in a `tp-notice data-tone="error"` that says how to fix it.
- **Lists and tables**: lists for things people act on, tables for things people compare. Right-align numbers (`style` is fine for `text-align`), mono for ids and amounts.
- **Cards**: group related content on the sheet with `tp-card`. A page of one list needs no card.
- **Empty and error states**: say what is missing and offer the one action that fixes it. Never a blank page.
- **Charts and graphics**: Reach first for `<Chart />` and `<MetricCard />` from `@turnpanel/app-sdk/react` (13 zero-dependency interactive SVG chart variants styled with Prism tokens, tooltips, and series toggles). For bespoke graphics, use SVG with token colours (`stroke: var(--tp-color-primary)`, `fill: var(--tp-color-accent)`), flat, with a text alternative. No chart library fetched from a CDN.
- **Unified Prism Substrate components (`@turnpanel/app-sdk/react`)**: TurnPanel's App SDK exports the exact same interactive component library used by Generative UI (`ui_show`), pre-styled by the base stylesheet in Obsidian Dark and Luminous Pearl Light with zero network requests:
  - `<SurfacePane title icon defaultLayout="tiled" | "single">` + `<Pane title icon span={3..12}>`: responsive 12-column bento grid with built-in Tiled / Single switcher and 1px top specular sheen.
  - `<MetricCard label value unit delta tone icon sparkline />`: KPI tile with tabular numerals, delta tone badge, and hover-scrubbable SVG sparkline.
  - `<Chart variant="..." />`: interactive SVG charts (`bar`, `bar-grouped`, `bar-stacked`, `area`, `line`, `pie`, `donut`, `scatter`, `radar`, `heatmap`, `funnel`, `gauge`, `range`).
  - `<DataTable columns rows filterKey selectable renderDetail />`: searchable, sortable, filterable, expandable table with CSV export.
  - `<CompareMatrix options onSelect />`: side-by-side comparison cards with recommended highlight and "Show differences only" switch.
  - `<KanbanBoard items onMove onAdd />`: Board / Checklist switcher with quick-add and accessible status progression.
  - `<CalendarPicker year month selectedDay slots onConfirm />`: month calendar and time-slot selector.
  - `<Simulator controls outputs onSubmit />`: sliders, numbers, and toggles with live-computed KPI outputs.
  - `<WeatherCard location days />`, `<PollCard question options onVote />`, `<DiffViewer tabs />`, and `<MapView places route onSelect />` (offline CSP-safe Prism coordinate map with pan, damped trackpad zoom, category filters, and popups).
- **Icons and emoji**: anchor with visuals. Every main object, section, nav item, status and empty state gets a consistent icon from the built-in set (or an emoji where it fits), beside its words. See "Visual anchors".
- **Numbers and dates**: `Intl.NumberFormat` and `Intl.DateTimeFormat`, one format per screen, tabular and right-aligned in columns; relative dates ("2 hours ago") where recency matters, with the absolute date in a `title`.

## Visual anchors

A wall of words is slow to scan. Give every main object, section, nav item, status and empty state a **visual anchor** beside its words, so people find their way at a glance: an icon from the built-in set, or an emoji where it fits the app's tone and content. An anchor has to help identify or scan something; if it doesn't, leave it out.

**Icons.** The SDK bundles an outline set, so nothing is fetched and it works offline:

```jsx
import { Icon } from "@turnpanel/app-sdk/react";

<button type="submit"><Icon name="plus" /> Add expense</button>
<button type="button" className="tp-icon-button" aria-label="Delete expense" title="Delete expense"><Icon name="trash" /></button>
<Icon name="warning" size={16} label="Over budget" />
```

- **One style**: outline on a 24-unit grid with a 2-unit round stroke, drawn in `currentColor`, so an icon takes the colour of the words beside it (`ink-muted` in a row, `primary-content` in the primary button) and switches with the theme. To tint one, set `color` on it or put it in a `tp-icon-tile`; never a `fill` or `stroke` of its own.
- **Three sizes**: `size={16}` beside 12-13px text, in meta lines and chips; `20` (the default) in buttons, list rows, nav and tabs; `24` in tiles and headers. One size per role on a screen, so icons line up in one column.
- **Names** (`iconNames` has them in code): actions `plus` `minus` `x` `check` `edit` `trash` `copy` `download` `upload` `external-link` `refresh` `undo` `search` `filter` `sort` `more` `menu` `settings` `link`; direction `chevron-down` `chevron-up` `chevron-left` `chevron-right` `arrow-left` `arrow-right` `arrow-up` `arrow-down`; status `circle` `check-circle` `info` `warning` `alert-circle` `help` `clock` `lock` `eye`; things `home` `inbox` `folder` `file` `book` `bookmark` `calendar` `list` `grid` `tag` `star` `heart` `flag` `bell` `mail` `message` `image` `map-pin` `globe` `briefcase`; people `user` `users`; money `wallet` `receipt` `credit-card` `cart`; data `chart-bar` `chart-line` `chart-pie` `activity` `target` `trophy`; machine `cpu` `memory` `disk` `gpu` `network` `machine`; life `flame` `droplet` `sun` `moon` `zap` `utensils`.
- **Your own icon**: `<Icon paths={["M4 12h16", { circle: [12, 12, 3] }, { rect: [4, 4, 16, 16, 3] }]} />` draws your shapes with the same grid, stroke and colour. A hand-written `<svg>` follows the same rules: `viewBox="0 0 24 24"`, `width` and `height` 16, 20 or 24, `fill="none" stroke="currentColor" strokeWidth={2}`, round caps and joins, class `tp-icon`, shapes on whole or half units so lines stay crisp.
- **Names for people**: beside a word the icon is `aria-hidden` (the `Icon` default). An icon-only button has an `aria-label` and a `title` saying what it does (`tp-icon-button`); an icon that stands alone with a meaning takes `label`.

**Emoji.** Welcome as content and as anchors: the titles of things people make (a habit "🏃 Morning run", a list "🛒 Groceries"), category and mood pickers, section markers, empty-state illustrations, status flavour ("🔥 12-day streak"). The rules:

- **One emoji per item or heading** at most, at the start, before the words.
- **Consistent per category**: the same category always has the same emoji, everywhere it appears. Let people pick an emoji for things they create; default to a sensible one per category.
- **Never the only carrier of meaning**: pair it with words, or give it an `aria-label`. Decorative emoji beside words get `aria-hidden="true"`, so screen readers don't read "running person" before every title.
- **The system emoji font only**: wrap it in `tp-emoji` (never emoji images, icon fonts or anything fetched).
- **Don't mix** emoji and icons for the same role on one screen: if categories are emoji, every category is an emoji; nav and actions stay icons.
- **In buttons**: fine where the emoji is the choice itself (a reaction picker, a mood or category picker, an emoji field), always with an `aria-label` and a `title`. Not on primary actions, destructive confirmations or anywhere in error text: those are words, with at most an icon.

**Other anchors.** All flat, on token colours, with colour that means something:

- **Tiles**: `tp-icon-tile` holds an icon or an emoji on a 7 to 12 percent tint (`data-tone`), for categories, list-row leads and dashboard sections. One tone per category, the same everywhere; neutral when the category has no colour meaning.
- **People**: `tp-avatar` with their photo or initials, never a generic user icon when you know who it is.
- **Apps and objects with a picture**: their own image or icon, in a tile of the same size as the icons beside it.
- **Empty states**: a `lg` tile with the object's icon or emoji above the sentence, or a small illustration drawn in SVG from token colours and `currentColor`.
- **Lists, nav and tabs**: a leading icon (or the item's emoji) per row, nav item and tab, in one column of one width.

```jsx
<ul className="tp-list">
  {habits.map((h) => (
    <li key={h.id}>
      <span className="tp-icon-tile" data-size="sm" aria-hidden="true"><span className="tp-emoji">{h.emoji}</span></span>
      <span className="tp-grow">{h.name}</span>
      <span className="tp-meta"><Icon name="flame" size={16} /> {plural(h.streak, "day", "days")}</span>
    </li>
  ))}
</ul>
<div className="tp-empty">
  <span className="tp-icon-tile" data-size="lg" data-tone="success" aria-hidden="true"><Icon name="target" size={24} /></span>
  <p>No habits yet. Add the first one you want to keep.</p>
</div>
```

`apps.test` reports `emoji-only-control` (an emoji as an action's only label, without an `aria-label`), `several-emoji` (more than one in a button or heading), `emoji-in-error`, `icon-size` (an icon off the 16, 20, 24 scale), `icon-colour` (an icon painted in anything but `currentColor`), and blocks an icon-only button with no name (`unnamed-control`).

## States

A screen is finished when each of its states is designed ([references/states.md](references/states.md) has the patterns):

- **First run and empty**: a `tp-empty` line that says what will be here, with the action that fills it. Filtered to nothing says what the filter hides and offers to clear it.
- **Loading**: a `tp-skeleton` of the real shape where the data goes, only before the first answer.
- **Populated and long**: realistic rows, long titles truncated on purpose, many rows grouped and searchable.
- **Error and retry**: the hooks return `error` and `reload`; writes go in `try`/`catch`. A `tp-notice data-tone="error"` says what failed and how to retry, and keeps what was on screen and what was typed. Offline (a tool that is `unavailable`) and permission denied (`forbidden`) where they apply.
- **Destructive**: delete with undo, or a confirmation that names what is lost.
- **Feedback**: quiet and in place (the new row, a "Saved" status), busy buttons disabled with a changed label.

`apps.test` reports `missing-empty-state` and `missing-error-state` when a data-backed app has none.

## Craft

The details that separate a made app from a generated one ([references/craft.md](references/craft.md) has the full list):

- Space from the scale, equal things equal, edges aligned; one `h1` and one focal point.
- Text truncates or wraps on purpose; plurals are right ("1 habit", "2 habits"); copy uses the app's own nouns and verbs.
- Numbers tabular, right-aligned and in one format; dates relative or absolute on purpose.
- Realistic content, never lorem ipsum or "Item 1" (`apps.test` reports `placeholder-copy`).
- Hover, focus, active and disabled states; Enter submits, Escape cancels; touch targets and visible actions at 390px; every screen checked in dark.
- **Avoid the generic look**: identical card grids for everything, decorative stat tiles, a centred hero in a tool, greeting headlines, badges on every row, random or inconsistent icons and emoji confetti (anchors are welcome, decoration is not; see "Visual anchors"), filler copy, every section boxed, rainbow colour, fake charts, decorative motion.

## Accessibility (the lint enforces these; the first five block install)

- Text at least 12px. Contrast at least 4.5:1 (3:1 for large text): stay on token pairs and it holds in both themes.
- Never remove focus outlines (`outline: none` is refused). The base has a visible focus ring.
- Every `<img>` has `alt` (empty `alt=""` if decorative). Every button has a name: an icon-only button carries an `aria-label` (`apps.test` blocks one without).
- Controls are at least 44px on touch. No horizontal overflow at 390px.
- Use real elements: `button` for actions, `a` for navigation, headings in order.

Style findings (hard-coded colour or font, gradient, shadow, off-palette values) do not block install but each needs a stated reason, so fix them instead.

## Example

A small app, complete: it loads with a skeleton of its rows, says when it is empty, shows failures with a retry, keeps what was typed when a save fails, removes with undo, and formats its count and dates. Icons anchor the add action, the empty state, each row's meta and the remove button, which is icon-only with a name.

```jsx
import { Icon, turnpanel, useDb } from "@turnpanel/app-sdk/react";
import { useState } from "react";

// db/001_init.sql: create table books (id integer primary key, title text not null, done integer not null default 0,
//   added_at text not null default (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')));
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const absolute = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const daysAgo = (iso) => relative.format(Math.round((Date.parse(iso) - Date.now()) / 86400000), "day");
const oneLine = { display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };

export default function App() {
  const { value: books = [], loading, error, reload } = useDb(
    "select id, title, done, added_at from books order by done, added_at desc",
  );
  const [title, setTitle] = useState("");
  const [problem, setProblem] = useState("");
  const [removed, setRemoved] = useState(null);
  const toRead = books.filter((book) => !book.done).length;

  // Every write leaves the page as it is and says what failed in one reserved place.
  async function write(sql, params, failure) {
    setProblem("");
    try {
      await turnpanel.db.exec(sql, params);
      return true;
    } catch {
      setProblem(failure);
      return false;
    }
  }

  async function add(event) {
    event.preventDefault();
    const text = title.trim();
    if (text && (await write("insert into books (title) values (?)", [text], `Couldn't add "${text}". Try again.`))) {
      setTitle(""); // only once it worked, so a failure keeps what was typed
    }
  }

  async function remove(book) {
    if (!(await write("delete from books where id = ?", [book.id], `Couldn't remove "${book.title}".`))) return;
    setRemoved(book);
    setTimeout(() => setRemoved((r) => (r === book ? null : r)), 6000);
  }

  async function undo() {
    const book = removed;
    setRemoved(null);
    await write(
      "insert into books (id, title, done, added_at) values (?, ?, ?, ?)",
      [book.id, book.title, book.done, book.added_at],
      `Couldn't bring back "${book.title}".`,
    );
  }

  return (
    <main className="tp-stack">
      <header className="tp-row">
        <span className="tp-icon-tile" data-tone="indigo" aria-hidden="true"><Icon name="book" size={24} /></span>
        <h1 className="tp-grow" style={{ margin: 0 }}>Reading list</h1>
        {books.length > 0 ? (
          <span className="tp-meta">{toRead > 0 ? `${plural(toRead, "book", "books")} to read` : "All read"}</span>
        ) : null}
      </header>

      <form className="tp-row" onSubmit={add}>
        <input aria-label="Book title" placeholder="Add a book" value={title} onChange={(e) => setTitle(e.target.value)} />
        <button type="submit" disabled={!title.trim()}><Icon name="plus" /> Add book</button>
      </form>

      {/* One reserved place for what failed and what just happened. */}
      <div className="tp-stack" aria-live="polite">
        {error ? (
          <div className="tp-notice tp-row" data-tone="error">
            <Icon name="alert-circle" />
            <span className="tp-grow">Couldn't load your reading list.</span>
            <button type="button" className="tp-ghost" onClick={reload}>Try again</button>
          </div>
        ) : null}
        {problem ? <p className="tp-notice" data-tone="error">{problem}</p> : null}
        {removed ? (
          <div className="tp-notice tp-row">
            <span className="tp-grow" style={oneLine}>Removed "{removed.title}"</span>
            <button type="button" className="tp-ghost" onClick={undo}><Icon name="undo" /> Undo</button>
          </div>
        ) : null}
      </div>

      {/* The skeleton has the rows' shape and shows only before the first answer. */}
      {loading ? (
        <ul className="tp-list" aria-hidden="true">
          {[1, 2, 3].map((n) => <li key={n}><span className="tp-skeleton tp-grow" style={{ height: 36 }} /></li>)}
        </ul>
      ) : null}
      {!loading && !error && books.length === 0 ? (
        <div className="tp-empty">
          <span className="tp-icon-tile" data-size="lg" data-tone="indigo" aria-hidden="true"><Icon name="book" size={24} /></span>
          <p>No books yet. Add the first one you want to read.</p>
        </div>
      ) : null}

      <ul className="tp-list">
        {books.map((book) => (
          <li key={book.id}>
            <input
              type="checkbox"
              aria-label={`Mark "${book.title}" as read`}
              checked={Boolean(book.done)}
              onChange={() => write("update books set done = 1 - done where id = ?", [book.id], `Couldn't update "${book.title}".`)}
            />
            <span className="tp-grow" style={{ minWidth: 0 }}>
              <span style={oneLine} title={book.title}>{book.title}</span>
              <time className="tp-meta" dateTime={book.added_at} title={absolute.format(new Date(book.added_at))}>
                <Icon name="clock" size={16} /> Added {daysAgo(book.added_at)}
              </time>
            </span>
            <button
              type="button"
              className="tp-ghost tp-icon-button"
              aria-label={`Remove "${book.title}"`}
              title="Remove"
              onClick={() => remove(book)}
            >
              <Icon name="trash" />
            </button>
          </li>
        ))}
      </ul>
    </main>
  );
}
```

No `style.css` was needed. Start from the scaffold `apps.create` returns; it already follows this. Run `apps.test` with `theme: "both"`, look at the four screenshots, fix anything that feels crowded, loud, generic or off-token, and do the refinement pass in [references/review.md](references/review.md) before `apps.install`.

## Updates without flicker

A live app refreshes all the time: `useDb` reruns on every `db.changed`, `useStorage` on `storage.changed`, a poll every few seconds. Each refresh must change only the values that changed. Swapping the page for a skeleton, a spinner or an empty list on each refresh makes the page flash, drops the person's focus and scroll, and throws away what they were typing.

The hooks do the hard part:

- **`loading` is true only before the first answer.** On every refresh after that (a change event, new arguments, `reload()`, a poll) the last value stays and `loading` stays false; `refreshing` is true while the next answer is on its way. Show a skeleton for `loading`, never for `refreshing` (at most a quiet hint, such as a dimmed timestamp).
- **Unchanged data keeps its identity.** A refresh that brings the same rows hands back the same array, and an unchanged row (matched by `id`) is the same object, so effects and memoised children that depend on it don't run again.
- **A value the person just set wins** over an older load that lands after it, so a field bound to `useStorage` never jumps back under their typing.
- **Polling is built in.** `useDb(sql, params, { every: 5000 })` and `useQuery(tool, args, { every: 5000 })` load again every 5 seconds while the app is shown, pause while it is hidden and catch up when it is shown again. For your own load (several calls combined), `useLive(load, key, { topics, every })` does the same. Don't write your own `setInterval` with `useState(null)` or reset state before fetching.

Your part:

- **Key every list item by a stable id** (`key={row.id}`), never by index or `Math.random()`, so React updates rows in place and a new row doesn't rebuild the others.
- **Never return early for `loading` around the whole page** and never set `key` on a container from data (`key={rows.length}`): both unmount everything under them. Keep the page's frame (heading, inputs, toolbar) rendered from the first frame and put the skeleton only where the data goes.
- **Keep what the person is doing in React state** (a draft, an open row, a filter), not derived from the data, so a refresh can't reset it. Don't copy rows into state in an effect (`useEffect(() => setDraft(rows), [rows])`): every refresh would overwrite the person's edit.
- **Write, then let the change event refresh.** After `turnpanel.db.exec(...)` don't call `reload()` or clear the list; `db.changed` brings the new rows in place.
- **Don't build HTML strings.** No `innerHTML` or `dangerouslySetInnerHTML` for content that updates; render elements so React changes only what differs.

```jsx
import { turnpanel, useDb } from "@turnpanel/app-sdk/react";
import { useState } from "react";

export default function Orders() {
  const [filter, setFilter] = useState("");
  // Polled for changes made outside the app; db.changed covers the app's own writes. A new filter keeps the
  // last rows on screen until its answer arrives, so typing never brings the skeleton back.
  const { value: orders = [], loading, refreshing, error, reload } = useDb(
    "select id, customer, status from orders where customer like ? order by id desc",
    [`%${filter}%`],
    { every: 10000 },
  );

  return (
    <main className="tp-stack">
      <header className="tp-row">
        <h1 className="tp-grow">Orders</h1>
        <span className="tp-meta" aria-live="polite">{refreshing ? "Updating" : `${orders.length} shown`}</span>
      </header>
      {/* Rendered from the first frame and never remounted: focus and typed text survive every refresh. */}
      <input aria-label="Filter by customer" placeholder="Filter" value={filter} onChange={(e) => setFilter(e.target.value)} />
      {/* A failed poll keeps the last rows on screen; the notice says so and offers a retry. */}
      {error ? (
        <div className="tp-notice tp-row" data-tone="error">
          <span className="tp-grow">Couldn't load orders.</span>
          <button type="button" className="tp-ghost" onClick={reload}>Try again</button>
        </div>
      ) : null}
      {loading ? <div className="tp-skeleton" style={{ height: 44 }} /> : null}
      {!loading && !error && orders.length === 0 ? (
        <p className="tp-empty">{filter ? `No orders from customers matching "${filter}".` : "No orders yet."}</p>
      ) : null}
      <ul className="tp-list">
        {orders.map((o) => (
          <li key={o.id}>
            <span className="tp-grow">{o.customer}</span>
            <span className="tp-chip" data-tone={o.status === "late" ? "warning" : undefined}>{o.status}</span>
          </li>
        ))}
      </ul>
    </main>
  );
}
```

Check it with `apps.test`: pass `steps` that type into a field and then wait for a change (or write rows from the page on a timer), and look at the screenshots: the field still holds the text and the list shows no skeleton.

## The app's icon

Give the app an icon: write a small `icon.svg` and set `"icon": "icon.svg"` in `manifest.json`. TurnPanel draws it in a rounded tile in the space panel and on the Apps page; without one the app shows the first letter of its name.

- SVG only, a square `viewBox`, up to **64 KiB**. Shapes, paths, gradients and text are fine.
- No `<script>`, no event handlers (`onclick` and friends), no `<foreignObject>`, no external `href` or `url(...)` (nothing but shapes inside the file); `apps.write`, `apps.test` and `apps.install` report these as problems.
- The tile is **masked to rounded corners**, so fill the whole square with the artwork (a background rect, not a floating glyph) and keep the mark away from the corners.

```json
{ "name": "Reading list", "icon": "icon.svg", "capabilities": ["storage"] }
```

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" fill="#2f6f5e"/>
  <path d="M20 16h24v34l-12-8-12 8z" fill="#fff"/>
</svg>
```

## How the app opens

An app opens as a **full-screen page**: the frame alone, rounded corners, no header, no title row and no border around it. Nothing above the app says its name, so **draw your own `h1`** if you want a title, and make the page fill the frame (the base `main` already centres and pads; for a tool-like app use `min-height: 100vh` on your root, never `width: 100vw`). Design for the page mount first; the same code may also render `inline` in a job (a card up to 640px tall), so read `turnpanel.context.mount` only if the two really differ. A person can also pin the app to the right sidebar (`mount` is `sidebar`: about 256px wide, full height), so keep layouts fluid down to that width. In the sidebar, draw like TurnPanel's own widgets: compact and graphical, with the React SDK's `WidgetFrame` (its `details` expand in place behind a chevron) and its building blocks `WidgetBar`, `WidgetRing`/`WidgetRings`, `WidgetStat`, `WidgetIcon`, `WidgetBadge`, `WidgetRow`, `WidgetAvatar`, `WidgetSparkline` and `WidgetAge`. Show numbers as bars or rings with the figure above or inside, name each reading in a word or two (a bar's `caption`) rather than an icon alone, keep text on its own line above a bar, one short word for a state that matters, and exact times, emails and sizes in a tooltip or the details. Give each piece its `label`: it is the screen-reader text and the tooltip.

TurnPanel **keeps an opened app running in the background**, hidden, when the person goes elsewhere, and shows it again as it was, so keep what the person is doing in React state rather than resetting on a timer. While hidden, `document.hidden` is true and `visibilitychange` fires on the document as for a background tab: pause polling there. The hooks' `every` option already does (see "Updates without flicker"); a `setInterval` of your own should skip its work while `document.hidden`. Animation frames and CSS animations are paused for you. An update to the app reloads it.

## Starting jobs from an app

An app can start a job (a conversation with an agent) when its manifest holds the grant. Add it to `capabilities`; the person approves it at install, in plain words.

```json
"capabilities": ["storage", "tools:jobs.start"]
```

```jsx
import { turnpanel } from "@turnpanel/app-sdk/react";
import { useEffect, useState } from "react";

function useJobStatus(jobId) {
  const [status, setStatus] = useState(null);
  useEffect(() => {
    if (!jobId) return;
    return turnpanel.subscribe("job.status", (e) => e.jobId === jobId && setStatus(e.status));
  }, [jobId]);
  return status;
}

async function summarise(book) {
  const job = await turnpanel.call("jobs.start", {
    message: { text: `Summarise "${book.title}" in three sentences and save it with the add_summary tool.` },
    title: `Summary: ${book.title}`,
    temporary: true,
  });
  return job.id; // then useJobStatus(job.id): queued, starting, running, waiting, idle, failed
}
```

- **The job shows under the app.** TurnPanel records the app as the job's origin (the server sets it; you cannot pass it), so the job is listed beneath the app's row in the sidebar instead of in Jobs, running and waiting first, and the person can open it like any job. It belongs to the person who used the app.
- **`temporary: true`** makes a throwaway job: it archives itself once its turn is over (done, failed or stopped) and while it is not waiting for an approval or an answer. Use it for work the person doesn't need to keep, such as a summary the app stores itself. Leave it out when the conversation is the point. Archived jobs only show under the app when the person turns on Show archived.
- **`job.status`**: `turnpanel.subscribe("job.status", listener)` delivers `{ jobId, status, reason? }` for each job this app started, to the person who owns it. It is available only with the `tools:jobs.start` grant. A job that waits on an approval has status `waiting`; tell the person it needs them rather than polling.
- **Getting the result back:** an app can't read a job's transcript. Give the agent a way to write its answer where the app can see it: declare an app tool (see "Giving agents tools"; the job calls it as `apps_<appId>_<name>`) that stores the result in the app's database, name it in the message, and let `useDb` update the page on `db.changed`. Programs in `bin/` can start jobs too (`turnpanel call jobs.start ...`) when the manifest holds the grant; their jobs show under the app as well.
- `jobs.start` also takes `harness`, `model`, `workdir` and `permissionMode` (the last only for people who may choose it); leave them out to use the space's defaults.

### A button that opens the job

Give the person a way to follow a job the app started or read its result: keep the job's id (in the database or `person` storage) and render a button with `useJobLink`. It needs only `tools:jobs.start`, and it works in the page, in the sidebar and on a phone.

```jsx
import { useJobLink } from "@turnpanel/app-sdk/react";

function OpenJobButton({ jobId }) {
  const job = useJobLink(jobId);
  if (job.link?.state === "missing") return <p className="tp-meta">This job was deleted.</p>;
  return (
    <button type="button" className="tp-tonal" disabled={!job.canOpen} onClick={() => job.open()}>
      {job.link?.state === "archived" ? "Open the archived job" : "Open the job"}
    </button>
  );
}
```

- **`job.open` takes the person to the job** in TurnPanel's main area. It is ordinary navigation: on a phone the drawers close on the way, and Back or the app's row in the panel brings them back to the app. Call it from a click, never on load.
- **Only jobs this app started.** The server checks that the job's origin is this app; any other id is refused with `forbidden`. Don't try to link to jobs a person started themselves.
- **Gone or archived jobs don't fail.** `job.link.state` is `available`, `archived` (it still opens, read-only, with Restore) or `missing` (deleted: `canOpen` is false, so show a short line instead of the button, as above). Temporary jobs archive themselves when they finish, so expect `archived`.
- Without React: `await turnpanel.job.check(jobId)` and `await turnpanel.job.open(jobId)` give the same `{ jobId, state, title?, status? }`; `job.open` doesn't navigate for a `missing` job. In `apps.test` every job is `missing`, since a test starts no jobs.

### Showing the job's chat in the app

Let the person follow a job and talk to it without leaving the app: render `JobChat` with the job's id. TurnPanel draws the job's own chat there (the transcript with live updates, tool calls, approvals and the message box), exactly as in a job's page, in the person's theme and on a phone. It needs only `tools:jobs.start`.

```jsx
import { JobChat } from "@turnpanel/app-sdk/react";

function SummaryChat({ jobId }) {
  return (
    <section className="tp-stack">
      <h2>Talk to the agent</h2>
      <JobChat jobId={jobId} style={{ height: 480 }} />
    </section>
  );
}
```

- **Give it room.** The chat fills the element: give it a height (480px by default), or let it grow in a flex column (`style={{ flex: 1, minHeight: 0 }}`). It scrolls by itself and follows the newest message. In the sidebar or an inline card use `compact`.
- **Options:** `readOnly` leaves out the message box (and the person can't answer approvals or edit messages there); `compact` leaves out the title row and the composer's model and mode controls, for a small space. Both can change while it is shown.
- **TurnPanel draws it over your page.** Nothing your page draws can cover it, so keep menus, popovers and dialogs clear of the chat, or stop rendering `JobChat` while one is open. Your code never sees what is in the conversation; to get a result back, use an app tool as above.
- **Only jobs this app started**, as with `useJobLink`; any other id shows "This app can show only the jobs it started." and is logged. A deleted job shows "This job was deleted." (pass `missing` for your own words); an archived one shows read-only with a line saying so. `onState(link, error)` tells you which.
- Without React: `const chat = turnpanel.job.embed(element, jobId, { readOnly, compact })`, then `await chat.ready` (the same `{ jobId, state }` as `job.check`), `chat.update({ compact: true })` and `chat.destroy()` when the element goes. In `apps.test` the job is `missing`, so the screenshot shows the element's own line.

## Sending the person somewhere in TurnPanel

An app can take the person viewing it to any TurnPanel page or open a dialog in their window (the Files page at a path, a space's settings, the New space dialog) with `actions.run`. For a job the app started, use `useJobLink` instead (above); it needs no extra grant. Add the grant, then call it from a click:

```json
"capabilities": ["storage", "tools:actions.list", "tools:actions.run"]
```

```tsx
<button type="button" onClick={() => turnpanel.call("actions.run", { id: "files.open", params: { file: "/space/report.pdf" } })}>
  Show the report
</button>
```

- `actions.list { search? }` gives the ids, labels and params (as JSON Schema) the person may use; check it instead of guessing ids. Params are strings.
- It only ever drives the viewing person's own window, and only what they could do there themselves. The result says whether a window got it (`delivered`); when none did, it carries a `link` you can show.
- Use it for a click, never by itself on load.

## Linking out to the web

A plain link opens outside TurnPanel: in a new tab in a browser, in the person's default browser in the desktop app and on a phone. No capability is needed.

```tsx
<a href="https://docs.example.org/guide" target="_blank" rel="noopener">Read the guide</a>
```

From code, call `openExternal(url)` (from `@turnpanel/app-sdk/react`, or `turnpanel.link.open(url)`) in a click or key handler:

```tsx
import { openExternal } from "@turnpanel/app-sdk/react";

<button type="button" onClick={() => openExternal(`https://maps.example.org/?q=${encodeURIComponent(place)}`)}>
  Show on the map
</button>
```

- **Only `https:` and `http:` addresses.** `javascript:`, `data:`, `file:`, `mailto:` and every other scheme are blocked (`openExternal` rejects with `invalid_input`, a link does nothing and logs a warning).
- **Only from the person's click or key press**, one link per click. A call on load, from a timer or seconds later after an `await` is refused with `forbidden`; open the link first, then do the slow work.
- A link to another site opens outside even without `target="_blank"`, so it never replaces your app. Links inside the app (`#section`) and links whose click you cancel with `preventDefault()` are left alone.
- The new tab gets no access to TurnPanel or your app (`noopener`, no referrer). To send the person somewhere in TurnPanel itself, use `actions.run` or `useJobLink` (above), not a link.

## Showing who is using the app

`useProfile()` gives the name and photo of the person viewing the app (never anyone else's, and no email or role). It needs no capability. `value.image` is a small `data:image/...;base64,` URL you can put straight in an `<img>`; it is `null` when the person has no photo, so draw a fallback such as their initials.

```tsx
import { useProfile } from "@turnpanel/app-sdk/react";

function Me() {
  const { value: me } = useProfile();
  if (!me) return null;
  const initials = me.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
  return (
    <div className="tp-row">
      {me.image
        ? <span className="tp-avatar"><img src={me.image} alt="" /></span>
        : <span className="tp-avatar" aria-hidden="true">{initials}</span>}
      <span>{me.name}</span>
    </div>
  );
}
```

- Without React: `await turnpanel.profile()` gives the same `{ id, name, image }`. The display name alone is also in `turnpanel.context.person.displayName`, without a call.
- In `apps.test` the person is the fictional "Sam Rivera" with no photo, so the screenshots show your fallback.
- Agents and scripts get the same answer from the `people.myProfile` tool (`people_myProfile` over MCP, `turnpanel people my-profile` in the CLI).

## Listing the people in the space

`usePeople()` gives everyone who can reach the space the app runs in: members of every role, viewers included, and the organization's admins, who reach every space. Each is `{ id, name, image }`, with `image` a data URL or `null` as for `useProfile()`, and no email or role. It never includes anyone from another space or organization, and it is the whole list in one answer, not a page of it. Add the grant to `capabilities`; the person approves it at install as "See the names and photos of the people in this space":

```json
"capabilities": ["storage", "tools:people.inSpace"]
```

```tsx
import { useProfile, usePeople } from "@turnpanel/app-sdk/react";

function Assignee({ onPick }: { onPick: (personId: string) => void }) {
  const { value: people = [] } = usePeople();
  const { value: me } = useProfile();
  return (
    <select aria-label="Assign to" onChange={(e) => onPick(e.target.value)} defaultValue={me?.id}>
      {people.map((p) => <option key={p.id} value={p.id}>{p.id === me?.id ? `${p.name} (you)` : p.name}</option>)}
    </select>
  );
}
```

- Without React: `await turnpanel.people()` gives the same array. Without the grant the call fails with `forbidden`.
- Keep the ids, not the names, in your data: names and photos change, so look them up from the list when you draw.
- In `apps.test` the space is three fictional people with no photos: Sam Rivera (the viewer), Priya Shah and Lee Okafor.

## Debugging

An app runs sandboxed in the person's page, so you can't see it unless you ask. Use these, in this order:

1. **`apps.test`** runs the app for real in a browser against a scratch copy of its database (built from `db/*.sql`, so your data is not touched). Open the PNGs it returns with `files.read` (they are in `/space/apps/<appId>/.test/`, one per theme and width). Read `errors` (uncaught errors, failed calls to the host, steps that didn't work), `console` and `lint`. Pass `steps` (`click`, `type`, `wait` by CSS selector) to get past a first screen, such as adding a row and then looking at the list.
2. **`apps.logs`** shows what people's copies of an installed app printed as warnings and errors, and which calls to the host failed. Read it first when someone says an app is broken, then reproduce with `apps.test` steps.
3. **`apps.inspect`** shows the manifest, build, granted capabilities, each table with its columns and row count, and the names of the keys in app storage. **`apps.query`** runs one read-only `select` on the app's database to check what is really stored (at most 200 rows).
4. **The loop:** change the files with `apps.write`, run `apps.test` again and look at the new screenshots, then `apps.install` to ship the fix. Installing keeps the app's data.

Things the sandbox does that surprise people. A `<form>` may never send itself anywhere: give it an `onSubmit` that calls `event.preventDefault()` and does the work, and Enter and the submit button both work. A call to a tool the manifest doesn't declare fails with `forbidden` (it shows in `errors` and in `apps.logs`). Nothing loads from the network. A tool declared in the manifest can't be run by `apps.test`; handle its error so the page still works.

## Giving agents tools

An app can offer tools to agents ("add this to my reading list"). Declare each in `manifest.json` and write the program in the app's `bin/`:

```json
"tools": [{
  "name": "add_book",
  "description": "Add a book to the reading list.",
  "input": { "type": "object", "properties": { "title": { "type": "string" } }, "required": ["title"] },
  "program": "add-book"
}]
```

`bin/add-book` starts with a `#!` line, reads one JSON value from stdin, does its work and prints one JSON value on stdout. A non-zero exit, output that isn't JSON, more than 1 MiB of output or more than 60 seconds is an error whose message carries the end of stderr, so print problems there. It runs as `space-runner` in `/space/apps/<appId>`, with `TURNPANEL_URL` and `TURNPANEL_TOKEN` in its environment: the `turnpanel` CLI works inside it, limited to the app's own `storage.*` and `db.*` and the `tools:` capabilities the manifest declares. Keep it short and plain; most programs call `turnpanel call db.exec ...` or write through the same tools the page uses.

After `apps.install` the tool exists as `apps.<appId>.<name>` (`apps_<appId>_<name>` over MCP). Test it by calling it yourself with sample input, then read the result, `apps_inspect` (it lists the tools and whether each program file exists) and `apps_query` to see what it changed. `apps.test` does not run it, because it works on the app's real data. The app's own page can call it with `turnpanel.call("apps.<appId>.<name>", args)`; its id is in the manifest.
