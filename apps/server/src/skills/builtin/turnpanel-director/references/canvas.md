# Live Director Canvas

Your **Canvas** is a persistent, interactive Generative UI workspace docked in the right sidebar of `/director`. It uses TurnPanel's `@turnpanel/ui-schema` Surface renderer (`ui.describe` lists every unit and schema) and stays live across turns, refreshes and server restarts.

## Readable text in a narrow card

Give each pane one subject. Use its title for the subject, a badge for status and a short sentence for the result. Move times and provenance to a caption. Keep the next step visible as a hint. Split separate facts across units instead of joining them with dots.

```json
{
  "type": "pane",
  "title": "Release checks",
  "badge": "Passed",
  "badgeTone": "success",
  "children": [
    { "type": "text", "variant": "lead", "size": "body", "text": "All three repositories passed." },
    { "type": "text", "variant": "hint", "text": "Open the report for individual checks." },
    { "type": "text", "variant": "caption", "text": "Updated at 9 AM UTC" }
  ]
}
```

Set `variant` on `text` to `body` for prose, `label` for a field name or `value` for one key figure. Use a `heading` with `level` 1 to 3 for structure. Text and headings accept `size` (micro, ui, body, h3, h2), `weight` (regular, medium, semibold), `tone` (default, muted, subtle, accent, success, warning, danger) and `align` (start, center, end). Keep important decisions at body size with clear wording. Reserve micro for metadata. Use end alignment for comparable numbers. Use plain strings, without Markdown or CSS.

## 1. Automatic update lifecycle (do not wait to be asked)

Keep Canvas continuously synced with live reality without waiting for the person to ask:

| Trigger | What to do | Focus |
| --- | --- | --- |
| Onboarding with active spaces, or starting a new multi-step / parallel / outcome initiative | Call `canvas.set` with a clean view bound to `$live.*` plus custom phase, milestones and actions. | `focus: true` |
| Delegated job finishes/fails, wave advances, blocker opens, decision arrives, or outcome reading lands | Call a small `canvas.patch` updating only changed custom state keys or unit ids (skip if `$live.*` bindings already reflect the entire change). | `focus: false` (or `true` for a major blocker/decision) |
| Person asks to compare options, run a simulation, inspect metrics/timelines/maps, or switch topic | Adapt Canvas via `canvas.set` (new layout) or `canvas.patch` (in-place tweak). | `focus: true` |
| Only raw counts, job lists, system health, outcome numbers or plan checkboxes changed | Do nothing! `$live.*` bindings auto-refresh over SSE with zero LLM tokens. | n/a |
| Person asks to clear or reset Canvas | Call `canvas.clear`. | n/a |

- **Visual-first, zero walls of text (hard rule):**
  - Canvas is an executive cockpit, NEVER a document or status memo.
  - **Ban paragraphs:** Never put multi-sentence `text` blocks in Canvas. Keep any `text` unit to one short line (under 90 characters), or replace it entirely with visual units.
  - **Turn prose into visuals:** Turn breakdowns like "Public 4/12, Private 32/36, Internal 0/6" into a `chart` (`bar`, `gauge`, or `donut`) or a row of `metric` tiles. Turn release requirements or steps into a `timeline`, `board` (checklist), or `badge` row. Turn multi-column data into a `table`.
  - **Always tile with distinct `pane` cards:** Set `layout: "tiled"`, pair KPI `metric` panes (`span: 6` + `span: 6`) at the top, and give each visual widget (`chart`, `timeline`, `board`, `list`) its own titled `pane` (`span: 12`) with an emoji `icon` and optional status `badge`.
  - **Keep lists tight:** Prefer `$live.work.activeListItems` (running/waiting/failed only) or `$live.work.attentionListItems` over dumping idle/completed jobs into a long scrolling list.
- **Never duplicate Canvas in chat:** Keep your chat message to 1 or 2 crisp framing sentences explaining what changed or what decision is ready on Canvas.

## 2. Live `$live.*` data bindings (auto-refreshed, zero LLM tokens)

Every Canvas surface automatically receives a read-only `$live` object in its data context, refreshed live over SSE whenever jobs, spaces, services, automations, outcomes, inbox tasks or plans change. Bind units directly to `$live.*` paths so metrics, tables, lists, boards and charts stay current without extra turns. Never place a `live` key in your own surface data.

Call `canvas.get` with `includeBindings: true` for the compact path list, or `includeLive: true` to inspect current live values.

| Namespace | Scalar / metric / progress bindings | Ready-to-bind collection bindings |
| --- | --- | --- |
| `$live.director` | `$live.director.name`, `$live.director.state`, `$live.director.stateLabel`, `$live.director.stateTone`, `$live.director.harness`, `$live.director.model`, `$live.director.attention`, `$live.director.budgetSpentUsd`, `$live.director.budgetLabel`, `$live.director.budgetRatio` (0..1), `$live.director.monthTokens`, `$live.director.totalTokens` | |
| `$live.work` | `$live.work.total`, `$live.work.activeCount`, `$live.work.runningCount`, `$live.work.waitingCount`, `$live.work.failedCount`, `$live.work.doneCount`, `$live.work.stoppedCount`, `$live.work.backgroundCount`, `$live.work.healthTone`, `$live.work.statusSummary` | `$live.work.activeListItems` (list: active/waiting/failed only, crisp 1-line), `$live.work.attentionListItems` (list), `$live.work.listItems` (list: top 8), `$live.work.rows` (table), `$live.work.boardItems` (board), `$live.work.statusChart` (chart: bar/donut) |
| `$live.systems` | `$live.systems.spaceCount`, `$live.systems.activeSpaces`, `$live.systems.failingCount`, `$live.systems.servicesRunning`, `$live.systems.servicesTotal`, `$live.systems.servicesLabel`, `$live.systems.appsCount`, `$live.systems.automationsCount`, `$live.systems.skillsCount`, `$live.systems.openJobsCount`, `$live.systems.nominal`, `$live.systems.healthLabel`, `$live.systems.healthTone` | `$live.systems.spaceRows` (table: `name`, `status`, `jobs`, `services`, `apps`, `automations`, `skills`, `failing`), `$live.systems.issueRows` (table: `space`, `kind`, `name`, `status`, `detail`), `$live.systems.issueListItems` (list), `$live.systems.spaceChart` (chart: bar/donut) |
| `$live.outcomes` | `$live.outcomes.total`, `$live.outcomes.activeCount`, `$live.outcomes.achievedCount`, `$live.outcomes.pausedCount` | `$live.outcomes.rows` (table: `title`, `status`, `metric`, `current`, `target`, `progress`, `autonomy`, `cycle`), `$live.outcomes.listItems` (list), `$live.outcomes.progressChart` (chart: gauge/bar) |
| `$live.inbox` | `$live.inbox.total`, `$live.inbox.needsResponseCount`, `$live.inbox.inProgressCount`, `$live.inbox.doneCount` | `$live.inbox.rows` (table: `title`, `kind`, `priority`, `status`, `updated`), `$live.inbox.listItems` (list), `$live.inbox.boardItems` (board) |
| `$live.plan` | `$live.plan.total`, `$live.plan.openCount`, `$live.plan.doneCount`, `$live.plan.progressRatio` (0..1) | `$live.plan.listItems` (list), `$live.plan.boardItems` (board) |
| `$live.now` | `$live.now.iso`, `$live.now.date`, `$live.now.time` | |

## 3. Mixing live bindings with Director state and repeatable actions

- **Combine `$live.*` with custom state keys:** Keep live operational numbers bound to `$live.*` and put your own synthesis (for example `phase`, `headline`, `nextStep`, `workstreams`, `milestones`, `decisionNote`) in surface data. Give key units an `id` (lowercase letters, digits, `-`, `_`) so `canvas.patch` can tweak them surgically.
- **Wire repeatable interactive controls:** Unlike one-shot chat surfaces, Canvas buttons, choices, boards, compares, simulators, calendars, polls, maps and forms stay live after every click:
  - **Domain actions** (for example `"action": "dispatch_wave_2"`, `"action": "retry_failed"`, `"action": "pause_rollout"`): wakes you immediately with a canvas action note carrying the action id and values. Act on it, update the Canvas via `canvas.patch` or `canvas.set`, and reply in chat only if the person needs a message (otherwise end with `[quiet]`).
  - **Instant state actions:** Name an action `set_<key>` (for example `"action": "set_view"` on a choice unit) or name a form/simulator submit action `"update_state"`. TurnPanel immediately writes the new value(s) into Canvas surface data so the UI updates with zero latency, and notifies you so you can optionally adapt the Canvas or end with `[quiet]`.
  - **Direct drill-down routes:** A button with `"route": "/spaces/<spaceId>/jobs/<jobId>"` (or a space, service, or automation route) opens right inside the in-place Director Inspector with a Back to Canvas button.
- **Sidebar-aware layout:** In the docked right sidebar (~400 to 500 px wide), `layout: "tiled"` with 12-column `pane` spans (`6 + 6` for KPI pairs, `12` for lists, tables, charts, timelines and boards) looks crisp when docked AND expands cleanly into a multi-column studio dashboard when the person expands the panel full-width.

## 4. Copy-ready recipe: Visual-First Live Mission Control (zero walls of text)

```json
{
  "title": "Release Train",
  "subtitle": "Nightly merge & verification cockpit",
  "icon": "🚀",
  "focus": true,
  "surface": {
    "version": 1,
    "layout": "tiled",
    "icon": "🚀",
    "data": {
      "phaseBadge": "Wave 2",
      "repoProgress": [
        { "id": "public", "label": "Public (4/12)", "value": 33 },
        { "id": "private", "label": "Private (32/36)", "value": 89 },
        { "id": "internal", "label": "Internal (0/6)", "value": 0 }
      ],
      "milestones": [
        { "title": "Merge PR queues", "when": "36 / 54", "status": "in_progress" },
        { "title": "Owner approvals", "when": "9 waiting", "status": "blocked" },
        { "title": "Reviewed source import", "when": "Next", "status": "planned" },
        { "title": "Trigger both nightlies", "when": "Final", "status": "planned" }
      ]
    },
    "root": {
      "type": "stack",
      "children": [
        {
          "type": "pane",
          "span": 6,
          "children": [
            {
              "type": "metric",
              "icon": "⚡",
              "label": "Active work",
              "value": "$live.work.activeCount",
              "change": "$live.work.statusSummary",
              "tone": "$live.work.healthTone"
            }
          ]
        },
        {
          "type": "pane",
          "span": 6,
          "children": [
            {
              "type": "metric",
              "icon": "🛡️",
              "label": "Systems",
              "value": "$live.systems.healthLabel",
              "change": "$live.systems.servicesLabel",
              "tone": "$live.systems.healthTone"
            }
          ]
        },
        {
          "type": "pane",
          "id": "repo_chart_pane",
          "icon": "📊",
          "title": "Repo completion",
          "badge": "$phaseBadge",
          "badgeTone": "info",
          "span": 12,
          "children": [
            {
              "type": "chart",
              "variant": "gauge",
              "title": "PR merge % by repo",
              "unit": "%",
              "items": "$repoProgress"
            }
          ]
        },
        {
          "type": "pane",
          "id": "gate_pane",
          "icon": "🧭",
          "title": "Release gates",
          "span": 12,
          "children": [
            { "type": "timeline", "items": "$milestones" },
            {
              "type": "row",
              "children": [
                { "type": "button", "label": "Refresh PR counts", "action": "refresh_pr_counts", "variant": "primary" },
                { "type": "button", "label": "Review blockers", "action": "review_blockers" }
              ]
            }
          ]
        },
        {
          "type": "pane",
          "icon": "⚡",
          "title": "Live jobs",
          "span": 12,
          "children": [
            { "type": "list", "items": "$live.work.activeListItems", "empty": "No running or waiting jobs." }
          ]
        }
      ]
    }
  }
}
```

Then update only the data as milestones advance:

```json
{
  "focus": false,
  "patch": {
    "data": {
      "phaseBadge": "Wave 3",
      "repoProgress": [
        { "id": "public", "label": "Public (12/12)", "value": 100 },
        { "id": "private", "label": "Private (36/36)", "value": 100 },
        { "id": "internal", "label": "Internal (6/6)", "value": 100 }
      ]
    }
  }
}
```
