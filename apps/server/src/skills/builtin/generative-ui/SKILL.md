---
name: generative-ui
description: Use whenever presenting structured data, charts, maps, tables, comparisons, task boards, schedules, calculators, forecasts, polls, timelines, or interactive choices in a TurnPanel job via ui_show.
---

# TurnPanel Generative UI Surfaces

TurnPanel gives every job an interactive Generative UI renderer (`ui_show` / `ui_update` / `ui_describe`). Every surface renders automatically inside TurnPanel's default Prism Substrate container pane with built-in **Tiled / Single** layout switching, **Copy**, and **Expand** controls. It shares the exact same unified Prism Substrate visual language and component vocabulary as `@turnpanel/app-sdk/react` (see the `prism-ui` and `build-apps` skills when building persistent TurnPanel apps).

## 1. Golden rules

1. **Hard rule: evaluate Generative UI first before writing text.** Before composing any text reply, always check whether the response should be sent as an interactive TurnPanel Surface (`ui_show`) instead of plain text. Only default to text-only when plain prose is clearly better (a simple 1 to 3 sentence answer, quick clarification, or an explicitly requested raw text, JSON, or code-only format). Never dump walls of Markdown tables, bulleted KPIs, ASCII charts, or coordinate lists when a native interactive widget lets the person sort, hover, filter, pan, or click.
2. **Never duplicate the surface in your text reply.** Write **one concise framing sentence** (the headline insight or what to pick) and let the surface carry the data. Repeating the same rows, metrics, or options in prose clutters the transcript.
3. **Pick the right container layout and fill the full width:**
   - Set `"layout": "single"` for one focused widget (one chart, one map, one comparison, one interactive table, one calendar, one form) so it spans 100% of the viewport width.
   - Set `"layout": "tiled"` with `pane` children (`span: 3 | 4 | 5 | 6 | 7 | 8 | 12`) for multi-widget dashboards, and **make every row's pane spans sum to `12`** (for example `4 + 4 + 4`, `6 + 6`, `7 + 5`, `8 + 4`, or `12`). Give multi-series charts (`area`, `line`, `bar-grouped`, `bar-stacked`, `scatter`, `heatmap`, `range`) `span: 12` when solo or `span: 6..8` paired with a sibling totaling `12`. Never place a `chart` inside a flex `row` unit (use `pane` tiles or `columns`).
4. **Wire `action` when the person should pick or confirm.** Units with `action` (`map`, `compare`, `board`, `calendar`, `simulator`, `poll`, `chart`, `table`, `choice`, `button`, `fields`) send structured outcomes back to you as the next user turn.
5. **Use emojis as crisp visual symbols and icons.** Set `icon` on the root surface, `pane` headers, `metric` tiles, `map` places (they render right inside each map pin and list row!), `compare` options, `weather` days, `poll` choices, `list` items, or `icon` units. Pick one clear, domain-relevant emoji per element (for example `📊`, `🗺️`, `☕`, `🚆`, `🌳`, `🏢`, `⚡`, `☀️`, `🌧️`, `📅`, `✅`, `🚀`) so the person can scan the surface instantly. Avoid stacking multiple emojis in a row.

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

## 2. Decision matrix: what unit to pick

| Person's need | Unit(s) | Layout |
|---|---|---|
| KPI pulse, metrics, cluster/business overview | `pane` + `metric` (with `sparkline`) + `chart` (`area`, `donut`, `bar-grouped`) | `"tiled"` |
| Time-series trend or comparison over time | `chart` (`variant: "area"` or `"line"`) | `"single"` or `"tiled"` |
| Category breakdown or budget split | `chart` (`variant: "donut"` or `"pie"`) | `"single"` or `"tiled"` |
| Positive/negative deltas or rankings | `chart` (`variant: "bar"`) or `"bar-grouped"` / `"bar-stacked"` | `"single"` |
| 2D correlation, multi-axis profile, activity grid, funnel, load, percentiles | `chart` (`scatter`, `radar`, `heatmap`, `funnel`, `gauge`, `range`) | `"tiled"` |
| Locations, venues, commute, travel itinerary, routes | `map` (OpenStreetMap with `places`, optional `route` and `action`) | `"single"` |
| 4+ structured rows to browse, search, sort or export | `table` (with `filterKey`, `detailKey`, `searchable`, `exportable`) | `"single"` |
| Choosing between 2 to 6 plans, tools, vendors, or approaches | `compare` (with `recommended`, `specs`, `action`) | `"single"` |
| Project tasks, sprint steps, or interactive checklist | `board` (`defaultView: "kanban"` or `"checklist"`, `allowAdd: true`) | `"single"` |
| Picking a date or meeting slot | `calendar` (`year`, `month`, `events`, `slots`, `action`) | `"single"` |
| Cost, loan, capacity, or sizing "what-if" estimator | `simulator` (`controls` + linear `outputs`, optional `action`) | `"single"` |
| Multi-day weather check | `weather` (`location`, `days` with `hourly`) | `"single"` |
| Quick team or personal vote | `poll` (`question`, `options`, `action`) | `"single"` |
| Rollout stages or milestones | `timeline` (`items` with `when`, `status`, `detail`) | `"single"` |
| Code patch or config preview | `diff` (`tabs` with `lines` or `code`) | `"single"` |
| Live background work progress | `progress` (updated in place with `ui_update`) | `"single"` |
| Secret, OAuth integration, setting, or consequential approval | Trusted units: `secret`, `connect`, `setting`, `approve` | `"single"` |

## 3. Good vs bad reply discipline

**Good reply:**
- Call `ui_show` with a titled `"tiled"` dashboard containing KPI sparklines, an area chart, and a donut chart.
- Text reply: `Cluster latency dropped 18% this week after local offload; click any series or slice below to drill in.`

**Bad reply:**
- Calling `ui_show` AND then writing a 15-bullet Markdown list repeating every number already shown in the surface.
- Answering "compare these 3 hosting plans" with a wall of prose when a `compare` surface lets the person toggle "Differences only" and click "Choose".

## 4. Copy-ready recipes

### Tiled KPI + Charts Dashboard
```json
{
  "version": 1,
  "layout": "tiled",
  "icon": "📊",
  "root": {
    "type": "stack",
    "children": [
      {
        "type": "pane",
        "span": 4,
        "children": [
          {
            "type": "metric",
            "icon": "✅",
            "label": "Jobs completed",
            "value": "1,428",
            "unit": "7d",
            "change": "+14%",
            "tone": "success",
            "sparkline": [148, 172, 165, 204, 219, 241, 279]
          }
        ]
      },
      {
        "type": "pane",
        "icon": "📈",
        "title": "Throughput",
        "span": 8,
        "children": [
          {
            "type": "chart",
            "variant": "area",
            "title": "Tokens by runtime",
            "unit": "k tok",
            "categories": ["Mon", "Tue", "Wed", "Thu", "Fri"],
            "series": [
              { "id": "local", "label": "Local", "values": [420, 480, 510, 590, 640] },
              { "id": "cloud", "label": "Hosted", "values": [290, 260, 245, 230, 210] }
            ]
          }
        ]
      }
    ]
  }
}
```

### Interactive OpenStreetMap Explorer
```json
{
  "version": 1,
  "layout": "single",
  "icon": "🗺️",
  "root": {
    "type": "map",
    "title": "Offsite Venues",
    "places": [
      { "id": "p1", "name": "Loomworks Co-op", "icon": "🏢", "category": "Workspace", "address": "412 NW Alder Way", "lat": 45.5262, "lng": -122.6814, "walkMin": 4, "note": "Primary studio with fiber and quiet rooms." },
      { "id": "p2", "name": "Harborline Roasters", "icon": "☕", "category": "Food", "address": "218 NW Dockside Ave", "lat": 45.5245, "lng": -122.6742, "walkMin": 7, "note": "Morning coffee stop with group tables." }
    ],
    "route": ["p1", "p2"],
    "action": "choose_venue"
  }
}
```

### Interactive What-If Simulator
```json
{
  "version": 1,
  "layout": "single",
  "root": {
    "type": "simulator",
    "controls": [
      { "name": "spaces", "label": "Active spaces", "kind": "slider", "min": 1, "max": 40, "value": 8, "unit": "spaces" },
      { "name": "backups", "label": "Offsite backups", "kind": "toggle", "value": true, "hint": "Hourly encrypted snapshots" }
    ],
    "outputs": [
      { "label": "Estimated monthly total", "base": 15, "terms": [{ "control": "spaces", "multiplier": 4.5 }, { "control": "backups", "multiplier": 20, "when": true }], "prefix": "$", "unit": "/ mo", "primary": true },
      { "label": "Space runtime", "terms": [{ "control": "spaces", "multiplier": 4.5 }], "prefix": "$" },
      { "label": "Backup vault", "terms": [{ "control": "backups", "multiplier": 20, "when": true }], "prefix": "$" }
    ],
    "action": "apply_budget",
    "submitLabel": "Apply budget"
  }
}
```

Call `ui_describe` with a specific `type` whenever you need the exact JSON schema for any unit.
