---
name: generative-ui
description: Use whenever presenting structured data, charts, maps, tables, comparisons, task boards, schedules, calculators, forecasts, polls, timelines, or interactive choices in a TurnPanel job via ui_show.
---

# TurnPanel Generative UI Surfaces

TurnPanel gives every job an interactive Generative UI renderer (`ui_show` / `ui_update` / `ui_describe`). Every surface renders automatically inside TurnPanel's default Prism Substrate container pane with built-in **Tiled / Single** layout switching, **Copy**, and **Expand** controls.

## 1. Golden rules

1. **Use `ui_show` proactively when visual or interactive UI wins.** Do not dump walls of Markdown tables, bulleted KPIs, ASCII charts, or coordinate lists when a native interactive widget lets the person sort, hover, filter, pan, or click.
2. **Never duplicate the surface in your text reply.** Write **one concise framing sentence** (the headline insight or what to pick) and let the surface carry the data. Repeating the same rows, metrics, or options in prose clutters the transcript.
3. **Skip `ui_show` when plain text is better.** Simple 1 to 3 sentence answers, quick clarifications, or responses where the person requested raw JSON, Markdown, or code only belong in plain text.
4. **Pick the right container layout:**
   - Set `"layout": "tiled"` with `pane` children (`span: 3 | 4 | 5 | 6 | 7 | 8 | 12`) for multi-widget dashboards (KPIs + charts + tables/maps).
   - Set `"layout": "single"` for one focused widget (one map, one comparison, one interactive table, one calendar, one form).
5. **Wire `action` when the person should pick or confirm.** Units with `action` (`map`, `compare`, `board`, `calendar`, `simulator`, `poll`, `chart`, `table`, `choice`, `button`, `fields`) send structured outcomes back to you as the next user turn.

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
  "root": {
    "type": "stack",
    "children": [
      {
        "type": "pane",
        "span": 4,
        "children": [
          {
            "type": "metric",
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
  "root": {
    "type": "map",
    "title": "Offsite Venues",
    "places": [
      { "id": "p1", "name": "Loomworks Co-op", "category": "Workspace", "address": "412 NW Alder Way", "lat": 45.5262, "lng": -122.6814, "walkMin": 4, "note": "Primary studio with fiber and quiet rooms." },
      { "id": "p2", "name": "Harborline Roasters", "category": "Food", "address": "218 NW Dockside Ave", "lat": 45.5245, "lng": -122.6742, "walkMin": 7, "note": "Morning coffee stop with group tables." }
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
