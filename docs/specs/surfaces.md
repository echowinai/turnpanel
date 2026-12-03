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
- **The `ui.show` tool,** for anything richer: `ui.show { surface, title? }` → `{ surfaceId }`, and `ui.update { surfaceId, patch }`. The surface appears in the job as a `surface.shown` event (job-events.md) and updates in place.

Agents reply in text or Markdown and prefer adding a surface when a visual, interactive or live view helps. The text should make sense on its own without repeating the surface. Call `ui.describe {}` for the component catalog and examples, or `ui.describe { type }` for a component's prop schema and allowed children. The catalog is generated from the same definitions used for validation. Harnesses with the short tool list can call these tools through `tools.call`.

Every harness can use both: inline tags need nothing but text, and `ui.show` is a registry tool. Harnesses whose output TurnPanel doesn't render as Markdown (a connected harness in someone's terminal) see only the tool, and its result says whether anyone saw the surface.

## 2. The document

```ts
interface Surface {
  version: 1;
  root: Unit;                  // a tree of units
  data?: Record<string, unknown>;  // values units bind to with "$path"
}
type Unit = { type: UnitType; id?: string; [prop: string]: unknown; children?: Unit[] };
```

**Units** (carried over from v1's `ui-schema`):
- Layout: `stack`, `column`, `columns`, `row`, `grid`, `section`, `card`, `divider`, `tabs`, `dialog`, `disclosure`
- Content: `heading`, `text`, `code`, `quote`, `timeline`, `icon`, `link`, `badge`, `metric`, `list`, `table`, `chart`, `fields`, `tooltip`, `banner`, and the media the inline tags stand for: `image`, `video`, `app`
- State: `progress`, `spinner`, `skeleton`, `empty`, `error`, `retry`
- Input: `button`, `confirm`, `input`, `textarea`, `select`, `choice`, `toggle`, `slider`

A `column` is a vertical group like `stack`. `columns` places two children side by side when its own width allows, with `ratio: "equal" | "wide-start" | "wide-end"`. The children stack in document order below 36rem. A `row` wraps, with optional `justify: "start" | "center" | "end" | "between"` and `stackOnNarrow: true` to arrange its children vertically below 28rem. `grid` treats `columns` as a maximum and reduces the number of tracks to fit the available width.

`chart` accepts a title, an optional unit and up to 24 labelled numeric values. Bars share a zero baseline and exact values are visible. `disclosure` is a labelled, keyboard-accessible group for supporting detail. It starts collapsed and opening it does not submit an answer.

`timeline` shows up to 24 milestones in the supplied order with optional dates, details and statuses. `code` displays a raw snippet with copy and optional syntax highlighting. `quote` displays a plain-text excerpt with optional attribution and an HTTPS source link.

A string prop that starts with `$` reads from `data` (`"$rows.0.name"`; write `$$` for a literal `$`). `fields` holds labelled values (`items`) and/or a form: input units inside it and a `button` with `submit: true`, which reports the values of the inputs in that `fields` unit. A `button` has an `action`, or opens an `href` (https only), a file `path` or a TurnPanel `route`, or does a registered action, `run: { id, params? }` (actions.md; an empty `label` takes the action's own, and the UI decides whether the id and params are good). A `choice` with `reply: true` sends its value as the person's message (this is what `<options>` becomes).

`ui.update`'s `patch` is `{ data?, units?, root? }`: `data` sets keys (a `null` removes one), `units` maps a unit id to props to merge (`null` removes a prop) or to `null` to remove the unit, and `root` replaces the whole tree. The result is validated like a new surface. Ids are `srf_<ulid>`.

Styling is not part of the document: units render in the organization's design language (`@turnpanel/tokens`), so a surface can't be off-brand, and there is no colour or CSS property to set. `packages/ui-schema` validates the document (unknown units, depth over 12, more than 500 units, or bound paths that don't exist are errors returned to the agent).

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
