# Surfaces: UI in a job

The one way an agent shows UI inside a job: a choice set, a form, a table of results, a progress readout. v1's two systems (composable surfaces in `ui-schema`, and the agent-UI component registry) become one: **surfaces**, defined in `packages/ui-schema`. Custom apps (apps.md) are a separate thing: installed tools, not in-chat UI.

## 1. Two ways to write one

Both produce the same surface document and render the same way.

- **Inline tags in a message,** for the common, small cases. The UI parses them from the assistant's Markdown:

  | Tag | Renders |
  |---|---|
  | `<button href="…">Label</button>`, `<button path="…">`, `<button route="…">` | A link, a file or a TurnPanel page. A path button for a folder opens it in Files. A file the page can preview (pictures, SVG drawn as an image, video, audio, PDF, and text and code read in part: screens.md, "File previews") opens it in a preview with Download, Open in app and Close (decided 2026-11-02, ticket #56); any other file opens on the person's computer when they are at the one running TurnPanel (`files.open`) and downloads it anywhere else, as v1 did. Every job is told about these tags in its guidance (`FILES_GUIDANCE`), since nothing else teaches them |
  | `<options><option>…</option></options>` | 2 to 4 reply chips; choosing one sends it as the person's message |
  | `<image path="…">Caption</image>`, `<video path="…" />` | Media from the space's files |
  | `<app id="…" view="…" />` | An installed app, inline (apps.md §5) |
  | `<action id="…" label="…" />`, `<action id="…" …>Label</action>` | A button that does a registered action in the person's window: a TurnPanel page or dialog (actions.md §3). Params are the other attributes, or JSON in `params='{…}'`. An unknown id or params that don't fit draw a dimmed, inert button with the reason as its tooltip. Jobs are told about it in `ACTIONS_GUIDANCE` |

  Unknown tags render as text. Tags never nest, and a tag's text is plain text: Markdown characters in a label or caption (`my_report.pdf`, `[draft]`) are shown as written, not refused. Attributes take double or single quotes. A tag inside code is code.

  A tag sits where it is written. The message is read as one Markdown document with each tag in its place, so a tag in a table cell, a list item or the middle of a sentence is drawn there as a compact chip, and the table or list stays whole. Tags on lines of their own, or ending a line of prose, form a block after the text: buttons in a run share a row, and a picture, video, set of choices or app has a row of its own. (Decided 2026-11-14: the message used to be cut at every tag, which broke a table with a button in it into loose cells.)

  A `<button>` whose target can't be used (not `https://`, a path that climbs out of the space, no target or two) is still drawn, as a dimmed, inert chip with the reason as its tooltip, the way an `<action>` with a problem is, so the person never sees the markup.
- **The `ui.show` tool,** for anything richer: `ui.show { surface, title? }` -> `{ surfaceId }`, and `ui.update { surfaceId, patch }`. The surface appears in the job as a `surface.shown` event (job-events.md) inside a default **container pane** styled in TurnPanel's Prism Substrate design language, and updates in place.

Director defaults to short spoken or written replies (director.md §12) and uses an in-chat surface when requested or essential, or maintains a persistent live **Canvas** surface in the right sidebar via `canvas.set` and `canvas.patch` with live `$live.*` bindings and repeatable `canvas.interact` actions (director.md §10, §11). For other jobs, before writing a plain-text reply, agents evaluate whether the response is better sent as an interactive TurnPanel Surface via `ui.show` (falling back to plain text only for short 1 to 3 sentence replies or explicitly requested raw text/JSON/code formats). Write one concise framing sentence in the text reply and never repeat the surface's metrics, tables, or bullet lists in prose. Call `ui.describe {}` for the component catalog and examples, or `ui.describe { type }` for a component's prop schema and allowed children. The catalog is generated from the same definitions used for validation. Harnesses also receive the built-in `generative-ui` skill (`/space/skills/generative-ui/SKILL.md`). Harnesses with the short tool list can call these tools through `tools.call`.

Every harness can use both: inline tags need nothing but text, and `ui.show` is a registry tool. Harnesses whose output TurnPanel doesn't render as Markdown (a connected harness in someone's terminal) see only the tool, and its result says whether anyone saw the surface.

## 2. The document

```ts
interface Surface {
  version: 1;
  layout?: "single" | "tiled";     // container pane mode: unified single pane or tiled bento grid
  icon?: string;                   // optional emoji or built-in icon name for the container pane header
  root: Unit;                      // a tree of units
  data?: Record<string, unknown>;  // values units bind to with "$path"
}
type Unit = { type: UnitType; id?: string; [prop: string]: unknown; children?: Unit[] };
```

**Container pane & layout modes.** Tool-emitted surfaces render inside a default Prism Substrate container pane with a compact header (optional emoji/icon badge, title, **Tiled / Single** layout toggle when multiple panes or sections are present, **Copy**, and **Expand** into a focused wide dialog) and a reserved status footer. Inline tags (`<button>`, `<options>`, `<image>`, `<video>`, `<app>`, `<action>`) render unframed in prose. `layout: "tiled"` arranges `pane` units in a responsive 12-column bento grid and automatically balances under-filled or orphaned rows (and enforces minimum spans for wide charts and widgets) so charts and panes always fill the viewport width; `layout: "single"` (the default) stacks them in one continuous sheet separated by `1px` hairlines. Surface icons (`surface.icon`, `pane.icon`, `metric.icon`, `list` items, `map` places, `compare` options, `weather` days, `poll` options, and `icon.name`) accept either a built-in glyph name or an emoji/symbol (such as `📊`, `🗺️`, `☕`, `☀️`, `✅`).

**Units** (extended from v1's `ui-schema`):
- Layout: `pane`, `stack`, `column`, `columns`, `row`, `grid`, `section`, `card`, `divider`, `tabs`, `dialog`, `disclosure`
- Content & Interactive Widgets: `heading`, `text`, `code`, `diff`, `quote`, `timeline`, `icon`, `link`, `badge`, `metric`, `list`, `table`, `chart`, `map`, `compare`, `board`, `calendar`, `simulator`, `weather`, `poll`, `fields`, `tooltip`, `banner`, and the media the inline tags stand for: `image`, `video`, `app`
- State: `progress`, `spinner`, `skeleton`, `empty`, `error`, `retry`
- Input: `button`, `confirm`, `input`, `textarea`, `select`, `choice`, `toggle`, `slider`

### Text hierarchy

`text` accepts a plain string and an optional `variant`. Use `body` for prose, `lead` for one important takeaway, `label` for a short field name, `value` for a prominent number, `caption` for metadata and `hint` for secondary instructions. A hint is visible to everyone. Put necessary decisions in the main text. With no variant, Canvas uses compact UI text and chat uses body text. Pane titles use the body size and semibold weight.

Both `text` and `heading` accept optional overrides. Use `size` (`micro`, `ui`, `body`, `h3`, `h2`), `weight` (`regular`, `medium`, `semibold`), `align` (`start`, `center`, `end`) and `tone` (`default`, `muted`, `subtle`, `accent`, `success`, `warning`, `danger`). Each override changes just that property. Heading levels 1 through 3 map to semantic h2 through h4 and default to sizes h2, h3 and body. Visual size never changes heading semantics. Use named tokens only. Text wraps and stays at least 12px.

A `pane` is a titled modular container (`title?`, `subtitle?`, `badge?`, `span?: 3 | 4 | 5 | 6 | 7 | 8 | 12`) that renders as a distinct elevated tile in `tiled` mode and as a cleanly divided section in `single` mode. A `column` is a vertical group like `stack`. `columns` places two children side by side when its own width allows, with `ratio: "equal" | "wide-start" | "wide-end"`, and the two always share its full width. The children stack in document order below 36rem. A `row` wraps, with optional `justify: "start" | "center" | "end" | "between"` and `stackOnNarrow: true` to arrange its children vertically below 28rem. `grid` treats `columns` as a maximum, never uses more tracks than it has children, and reduces the number per line to fit the available width (12rem per track, one per line in a narrow pane); every line, including a shorter last one, stretches to the full width. A `pane`'s `span` places it only among the panes of a tiled group; a pane inside `columns`, `row` or `grid` fills the space that layout gives it. Multi-item widgets (`compare` options, `weather` days) likewise wrap their items into lines that fill the width, however many items there are. (Decided 2026-12-10: fixed three-track rows left a third of the panel empty for two items.)

`chart` supports interactive visualizations bound to TurnPanel's semantic Prism Spectrum tokens, with hover tooltips, clickable legend filtering, and optional `action` callbacks. Area, line, grouped and stacked bar, scatter, heatmap, and range plots fit the available width of their surface or pane while keeping a fixed plot height and legible text. Area, line, grouped and stacked bar, heatmap, and range plots show fewer axis labels when space is tight.
- Default (`variant` omitted or `"bar"`): signed horizontal bar chart with a shared zero baseline (`items`).
- `"bar-grouped"` and `"bar-stacked"`: multi-series column bars (`categories`, `series`) with a live grouped/stacked toggle.
- `"area"` and `"line"`: multi-series smooth or linear curves (`categories`, `series`) with hover crosshair and fill toggle.
- `"pie"` and `"donut"`: proportional slices (`items`) with interactive hover expansion, center KPI readout, and pie/donut toggle.
- `"scatter"`: bubble/scatter plot (`points` with `x`, `y`, optional `size` and `group`, `xLabel`, `yLabel`).
- `"radar"`: multi-entity spider comparison (`axes`, `series`).
- `"heatmap"`: 2D activity matrix (`days`, `hours`, `matrix`).
- `"funnel"`: conversion stages (`items`) with step-to-step conversion badges.
- `"gauge"`: radial KPI rings (`items` with `value` 0..100 and optional `detail`).
- `"range"`: percentile/range band curve (`bands` with `label`, `low`, `mid`, `high`).

`map` renders an interactive OpenStreetMap explorer (`places`, optional `center`, `zoom`, `route`, `action`). People can pan, zoom, switch between theme-matched and standard tiles, filter places by category, search the companion list, inspect popups, and optionally select a place back to the agent. On touch screens, dragging with one finger pans the map, and pinching zooms continuously around the moving midpoint of two fingers. These gestures belong to the map viewport, so they leave the surrounding transcript and drawers in place. Touch zoom buttons have 44 px targets. In air-gapped mode (config-and-air-gap.md) or when tiles cannot load, `map` makes no external tile requests and renders its crisp vector coordinate grid with pins and routes intact.

`table` supports live search, column sorting, optional status pill filters (`filterKey`), multi-row selection, expandable row detail (`detailKey`), and CSV export. `compare` shows side-by-side option cards with a "Differences only" toggle and an optional selection `action`. Widget layouts follow the width of the unit itself (the chat column or surface pane), never the browser window: `compare` shows one card per row below 34rem, two from 34rem and three from 52rem, with three options at medium width wrapping 2 + 1. Compare cards and weather days expand to fill each row. A compare card narrower than 17rem stacks each spec label above its value; a wider card puts them side by side with the label kept whole and the value wrapping at word boundaries (breaking inside a word only when one word is wider than the card). The option tag stays on one line and moves under the name when the two do not fit. The `board` Kanban shows its three columns from 36rem, `weather` days use two, three (from 22rem) or five (from 34rem) tracks, and `map` puts the place list beside the map from 48rem. `board` provides a switchable Kanban and Checklist task tracker with live progress, inline add, status movement, and optional `action`. `calendar` renders a month grid with event markers, day agenda, and selectable time slots (`action`). `simulator` pairs interactive sliders and switches with deterministic declarative linear formulas (no arbitrary code execution) for live what-if calculations and an optional apply `action`. `weather` shows a multi-day clickable forecast with an interactive hourly temperature curve. `poll` renders an interactive live vote bar widget (`action`). `diff` displays tabbed code and line diffs with copy and wrap controls. `metric` optionally accepts a `sparkline` array for scrubbable KPI cards. `timeline` supports up to 24 clickable milestones with expandable details and step navigation. `disclosure` is a labelled, keyboard-accessible group for supporting detail. It starts collapsed and opening it does not submit an answer. `code` displays a raw snippet with copy and optional syntax highlighting. `quote` displays a plain-text excerpt with optional attribution and an HTTPS source link.

A string prop matching `$key` or `$rows.0.name` reads from `data` (currency strings like `$5` or `$48 / mo` stay literal, and `$$` escapes a literal `$` before a key). `fields` holds labelled values (`items`) and/or a form: input units inside it and a `button` with `submit: true`, which reports the values of the inputs in that `fields` unit. A `button` has an `action`, or opens an `href` (https only), a file `path` or a TurnPanel `route`, or does a registered action, `run: { id, params? }` (actions.md; an empty `label` takes the action's own, and the UI decides whether the id and params are good). A `choice` with `reply: true` sends its value as the person's message (this is what `<options>` becomes).

`ui.update`'s `patch` is `{ data?, units?, root? }`: `data` sets keys (a `null` removes one), `units` maps a unit id to props to merge (`null` removes a prop) or to `null` to remove the unit, and `root` replaces the whole tree. The result is validated like a new surface. Ids are `srf_<ulid>`.

Styling is not part of the document: units render in the organization's design language (`@turnpanel/tokens`), so a surface can't be off-brand, and there is no colour or CSS property to set. `packages/ui-schema` validates the document (unknown units, depth over 12, more than 500 units, or bound paths that don't exist are errors returned to the agent).

In chat and Canvas, surface text wraps at word boundaries, with emergency breaks for tokens wider than their available space. Badges grow to contain wrapped labels. Tables reserve space for compact headers, badges and monospaced values, cap the width of unusually long compact values, and keep the toolbar outside the keyboard-focusable horizontal scroll region. Prose cells wrap within their columns.

## 3. Results: what the agent gets back

Input units report **declared outcomes**, never the DOM or form state at large.

- A `button` or `choice` reports `{ surfaceId, action: "<id>", value? }`. A form (`fields` with a submit `button`) reports the values of its named inputs.
- A person's answer goes through `ui.respond` (acting on the job; the outcome must be one the surface offers). Results arrive as a `surface.result` job event, and as the next user turn for the job's harness ("Chose: Ship on Friday"), so harnesses with no tool for waiting still receive it.
- **Trusted units.** A few units handle data the agent must not see and report only an outcome. These replace v1's agent-UI registry:

  | Unit | Does | Reports |
  |---|---|---|
  | `secret` | Saves a value as a space or personal secret (secrets.md) | `{ saved: true, name }` |
  | `connect` | Starts an integration's setup (integrations.md §5) | `{ connected: true, connection }` or `{ cancelled: true }` |
  | `approve` | A consequential confirmation bound to an exact action | `{ approved, by }` |
  | `setting` | Changes one declared setting the person may change | `{ changed: true, key }` |

  Their outcomes are `{ kind: "secret", saved: true, name }`, `{ kind: "connect", connected: true, connection }`, `{ kind: "approve", approved }` (who is on the event) and `{ kind: "setting", changed: true, key }`, or a `cancelled` outcome; any other field, a secret's value included, is refused. The UI draws these units with its own faces, never from the document. Each trusted unit has a stable id, a contract version, declared inputs and declared outcomes in `packages/ui-schema`; adding one is a reviewed change, never something an agent defines.

## 4. Who can act

- Anyone who can read the job sees its surfaces. Acting on an input unit needs `act` on the job (jobs.md), and a trusted unit acts with the rights of the person who pressed it.
- A surface is **live while its job is**: once the job is archived, inputs are disabled and the surface shows its final state.
- A result is recorded once: the first person to submit wins, and others see who answered.

## 5. Audit

`surface.shown` and `surface.result` are job events. Trusted units write their own audit events (`secret.created`, `integration.connected`, `setting.changed`) with the person who acted; values never appear in either.
