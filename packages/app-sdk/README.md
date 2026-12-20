# @turnpanel/app-sdk

What an app uses inside its sandboxed iframe in TurnPanel (`docs/specs/apps.md`). The iframe has an opaque
origin, no network and no browser storage, so everything goes through the host over a typed `postMessage`
bridge. Tool types are generated from `@turnpanel/api`, never retyped.

Add this migration as `db/001_init.sql` in the app folder so preview and install can create the table used by the example.

```sql
CREATE TABLE notes (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL
);
```

```jsx
import { turnpanel, useContext, useDb } from "@turnpanel/app-sdk/react";

export default function App() {
  const { person } = useContext();
  const { value: notes = [] } = useDb("select id, text from notes order by id desc");
  return (
    <main>
      <h1>Notes for {person.displayName}</h1>
      <button onClick={() => turnpanel.db.exec("insert into notes (text) values (?)", ["Buy tea"])}>Add</button>
      <ul>{notes.map((n) => <li key={n.id}>{n.text}</li>)}</ul>
    </main>
  );
}
```

## Entry points

| Import | For |
|---|---|
| `@turnpanel/app-sdk` | The client: `connect`, `createClient`, types such as `AppToolInput<"memory.search">` |
| `@turnpanel/app-sdk/react` | `turnpanel`, `useContext`, `useProfile`, `useStorage`, `useQuery`, `useDb`, `useLive`, `useAction`, `useJobLink`, `JobChat`, the built-in `Icon` set, the sidebar widget building blocks, and the unified Prism Substrate UI components (`SurfacePane`, `Pane`, `MetricCard`, `Chart`, `DataTable`, `CompareMatrix`, `KanbanBoard`, `CalendarPicker`, `Simulator`, `WeatherCard`, `PollCard`, `DiffViewer`, `MapView`). A hook's `loading` is the first load only; refreshes keep the last value (`refreshing`) |
| `@turnpanel/app-sdk/components` | Direct import for the unified Prism Substrate layout & interactive widget components |
| `@turnpanel/app-sdk/charts` | Direct import for `Chart` (13 SVG variants) and `MetricCard` |
| `@turnpanel/app-sdk/protocol` | The bridge messages, shared with the host page (`AppFrame`) |
| `@turnpanel/app-sdk/runtime` | `start(App)`, which the server's build wraps around an app's entry |

## The client

- `turnpanel.call(tool, args)` calls a registry tool the app's manifest declares (`tools:<name>`). Undeclared
  tools are refused by the host with `forbidden` (and `details.reason: "not_declared"`); tools apps can't call at all fail locally.
- `profile()` (and `useProfile()` in React) gives the viewer's own `{ id, name, image }` from `people.myProfile`, with
  no capability needed. `image` is a data URL for an `<img>` src, or null when they have no photo: show initials.
- `people()` (and `usePeople()` in React) gives everyone who reaches the app's space, as `{ id, name, image }[]` from
  `people.inSpace`, and never anyone outside it. It needs `tools:people.inSpace` in the manifest's `capabilities`.
- `storage.get/set/delete/list` with `scope: "app" | "person" | "shared:<name>"`. `person` values are private
  to the viewer and enforced by the host.
- `db.query/exec/batch` run on the app's own SQLite database. Parameters are always bound.
- `subscribe("db.changed" | "storage.changed" | "job.status" | ..., listener)`. `job.status` delivers
  `{ jobId, status, reason? }` for jobs this app started and needs the `tools:jobs.start` grant.
- Starting a job: with `"tools:jobs.start"` in the manifest's `capabilities`,
  `turnpanel.call("jobs.start", { message: { text }, temporary: true })`. The job's origin is the app (set by the
  server), so it lists under the app in the sidebar; `temporary: true` archives it when its turn settles.
- Opening a job the app started: `job.check(jobId)` and `job.open(jobId)` resolve with `{ jobId, state, title?, status? }`
  (`state` is `available`, `archived` or `missing`); `job.open` takes the person to the job unless it is `missing`.
  A job the app didn't start is refused with `forbidden`. `useJobLink(jobId)` from `@turnpanel/app-sdk/react` gives
  a button `canOpen` and `open()`.
- Showing a job's chat in the app: `job.embed(element, jobId, { readOnly, compact })` returns a handle
  (`ready`, `update(options)`, `destroy()`), and `<JobChat jobId readOnly compact />` from `@turnpanel/app-sdk/react`
  wraps it. TurnPanel draws its own chat over the element (transcript, tool calls, live updates, message box); the SDK
  only tells the host where the element is (`embed` and `unembed` messages). Same rule as `job.open`: only jobs the
  app started, and a `missing` job is drawn nowhere.
- Host APIs: `nav.open`, `present`, `exitPresent`, `exportPdf`, `clipboard.write`, `link.open`, `job.*`, and
  `context` (`theme`, `mount`, `viewId`, `props`, `person.displayName`).
- Links out: `openExternal(url)` (the same as `link.open`) opens an `https:` or `http:` address in a new tab or the
  default browser, from a click only. The runtime sends clicks on links that would leave the app (`target="_blank"`,
  another site) the same way, since the sandboxed frame can't open them itself.
- `ui.token("color-ink")` reads a design token; the host injects the tokens and a base stylesheet.

## Unified Prism Substrate components

`@turnpanel/app-sdk/react` exports the same Prism Substrate interactive component suite used across TurnPanel's Generative UI surfaces, pre-styled by the host's base stylesheet in Obsidian Dark and Luminous Pearl Light with zero network requests:

```jsx
import { Chart, DataTable, MetricCard, Pane, SurfacePane } from "@turnpanel/app-sdk/react";

export function Pulse({ rows }) {
  return (
    <SurfacePane title="Cluster Pulse" icon="📊" defaultLayout="tiled">
      <Pane title="Throughput" icon="zap" span={4}>
        <MetricCard label="Completed" value={42} delta="+14%" tone="success" sparkline={[12, 24, 31, 42]} />
      </Pane>
      <Pane title="Trend" icon="chart-line" span={8}>
        <Chart variant="area" categories={["Mon", "Tue", "Wed"]} series={[{ id: "local", label: "Local", values: [12, 24, 36] }]} />
      </Pane>
      <Pane title="Jobs" icon="list" span={12}>
        <DataTable columns={[{ key: "name", label: "Name" }, { key: "runs", label: "Runs", align: "end", mono: true }]} rows={rows} />
      </Pane>
    </SurfacePane>
  );
}
```

| Component | Purpose |
|---|---|
| `SurfacePane`, `Pane` | Prism Substrate container with 1px top specular sheen and **Tiled** (12-col bento grid, `span: 3..12`) / **Single** hairline sheet toggle |
| `MetricCard` | KPI value with emoji or `Icon` anchor, delta tone pill, and hover-scrubbable SVG sparkline |
| `Chart` | 13 interactive SVG chart variants (`bar`, `bar-grouped`, `bar-stacked`, `area`, `line`, `pie`, `donut`, `scatter`, `radar`, `heatmap`, `funnel`, `gauge`, `range`) with tooltips and series toggles |
| `DataTable` | Searchable, sortable, filterable, expandable, selectable table with CSV export |
| `CompareMatrix` | Side-by-side comparison cards with recommended highlight and "Show differences only" toggle |
| `KanbanBoard` | Board / Checklist switcher with inline quick-add and accessible status progression |
| `CalendarPicker` | Month grid and time-slot selector with confirm callback |
| `Simulator` | Reactive sliders, numbers, and toggles with live-computed KPI outputs |
| `WeatherCard` | Multi-day forecast cards with active day selection |
| `PollCard` | Interactive voting options with animated percentage share bars |
| `DiffViewer` | Multi-tab diff & code viewer with line numbers, Prism token tints, and copy button |
| `MapView` | Offline CSP-safe Prism coordinate map with pan, damped trackpad zoom, category filters, searchable place list, route line, and popups |

## Sidebar widgets

An app pinned to the right sidebar (`mount` is `sidebar`, about 256px wide) can draw with the same compact pieces
as TurnPanel's own widgets, styled by the base stylesheet's `tp-widget` and `tp-w*` classes in light and dark.
Show data as graphics with a short number, keep words for what an icon can't say, and put exact times, emails
and sizes in a tooltip or the frame's `details`. Every piece takes a `label`: its screen-reader text and tooltip.

```jsx
import { useDb, WidgetAge, WidgetBadge, WidgetBar, WidgetFrame, WidgetRing, WidgetRings, WidgetRow } from "@turnpanel/app-sdk/react";

export function Builds() {
  const { value: [queue] = [] } = useDb("select pct, paused, checked_at from queue");
  if (!queue) return null;
  return (
    <WidgetFrame
      title="Builds"
      actions={<WidgetAge at={queue.checked_at} />}
      details={<p>Queue {queue.pct}% full, checked {new Date(queue.checked_at).toLocaleString()}</p>}
    >
      <WidgetBar value={queue.pct} label={`Queue ${queue.pct}% full`} caption="Queue" />
      {queue.paused ? <WidgetBadge tone="warning">Paused</WidgetBadge> : null}
      <WidgetRings>
        <WidgetRing value={42} caption="CPU" label="CPU 42%, 8 cores" />
        <WidgetRing value={91} caption="Disk" label="Disk 91%, 455 GB of 500 GB" />
      </WidgetRings>
    </WidgetFrame>
  );
}
```

| Piece | Draws |
|---|---|
| `WidgetFrame` | The flat card, title row and `actions`; with `details`, a chevron that expands them in place (`open`, `defaultOpen`, `onOpenChange`) |
| `WidgetBar` | Two lines: an icon, the `caption` naming it ("CPU", "5 hours"), quiet `aside` text and the mono percent, then a thin full-width bar under them; `null` reads "Not reported" |
| `WidgetRing`, `WidgetRings` | A small ring with the percent inside and a `caption` under it; a row of them sharing the width |
| `WidgetStat` | A glyph and a short mono number ("~8m", "4.1 GB") |
| `WidgetIcon` | An icon in place of a label |
| `WidgetBadge` | One short word for a state that matters (Paused, Limited, Error), with a glyph and a `tone`; never colour alone |
| `WidgetRow` | One line of parts that doesn't wrap; `current` marks the row in use |
| `WidgetAvatar` | Initials in a circle; `active` adds a dot |
| `WidgetSparkline` | A trend line, newest on the right |
| `WidgetAge` | The quiet updated indicator: a clock and "2m", the exact time on hover; `outOfDate` turns it into a warning sign |
| `widgetTone(pct)` | `primary`, then `warning` from 70 and `error` from 90 |

## Icons

`Icon` draws one icon from a built-in outline set bundled in the SDK (nothing is fetched): a 24-unit grid, a
2-unit round stroke, `currentColor`, at 16, 20 (the default) or 24px. `iconNames` lists the names and `iconSizes`
the scale. Beside a word the icon is hidden from screen readers; pass `label` when it stands alone, or put an
`aria-label` on the icon-only button. Pass `paths` (path `d` strings, `{ circle: [cx, cy, r] }` or
`{ rect: [x, y, w, h, r] }` on the same grid) for an icon the set lacks.

```jsx
import { Icon } from "@turnpanel/app-sdk/react";

<button type="button" className="tp-ghost" aria-label="Delete habit" title="Delete habit">
  <Icon name="trash" />
</button>
<span className="tp-icon-tile" data-tone="success"><Icon name="flame" size={24} /></span>
```

Many shapes follow Lucide (ISC licence); the notice is in `src/icons.ts`.

## The app's page

An app opens as a full-screen page with no header or border, only the rounded frame, so it draws its own title.
`manifest.json` may name an `icon` (an `icon.svg`: SVG only, up to 64 KiB, no scripts, event handlers,
`<foreignObject>` or external references), which is shown masked to rounded corners.

## Generated types

`src/generated/tools.gen.ts` lists every registry tool exposed to the `app` caller, with input and output types
taken from the zod definitions in `packages/api`. After adding or changing a tool, rebuild the api package and run
`pnpm --filter @turnpanel/app-sdk generate`; a test fails when the file is stale.
