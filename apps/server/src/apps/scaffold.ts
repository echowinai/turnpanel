import { appTools, newId } from "@turnpanel/api";
import { SDK_VERSION } from "./manifest.js";

const { APP_TEMPLATES } = appTools;

export type AppTemplate = (typeof APP_TEMPLATES)[number];

export interface ScaffoldFile {
  path: string;
  content: string;
}

// The scaffolds are the exemplar of the design language (the build-apps skill): semantic HTML, the base
// stylesheet's classes, tokens only, and no CSS of their own.

const MAIN_BLANK = `import { useContext } from "@turnpanel/app-sdk/react";

export default function App() {
  const { person } = useContext();
  return (
    <main className="tp-stack">
      <h1>Hello, {person.displayName}</h1>
      <p>This app is yours to shape. Read the build-apps skill, edit main.jsx, then run apps.test.</p>
      <section className="tp-card tp-stack">
        <p className="tp-label">Start here</p>
        <p>Plain HTML is already styled. Add structure and content; reach for CSS last.</p>
        <div className="tp-row">
          <button type="submit">Primary action</button>
          <button className="tp-tonal">Second action</button>
          <button className="tp-ghost">Quiet action</button>
        </div>
      </section>
    </main>
  );
}
`;

const MAIN_TRACKER = `import { Icon, turnpanel, useDb } from "@turnpanel/app-sdk/react";
import { useState } from "react";

const plural = (n, one, many) => \`\${n} \${n === 1 ? one : many}\`;
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const absolute = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const daysAgo = (iso) => relative.format(Math.round((Date.parse(iso) - Date.now()) / 86400000), "day");
const oneLine = { display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };

export default function App() {
  const { value: items = [], loading, error, reload } = useDb(
    "select id, title, done, added_at from items order by done, added_at desc",
  );
  const [title, setTitle] = useState("");
  const [problem, setProblem] = useState("");
  const [removed, setRemoved] = useState(null);
  const open = items.filter((item) => !item.done).length;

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
    if (text && (await write("insert into items (title) values (?)", [text], \`Couldn't add "\${text}". Try again.\`))) {
      setTitle(""); // only once it worked, so a failure keeps what was typed
    }
  }

  async function remove(item) {
    if (!(await write("delete from items where id = ?", [item.id], \`Couldn't remove "\${item.title}".\`))) return;
    setRemoved(item);
    setTimeout(() => setRemoved((r) => (r === item ? null : r)), 6000);
  }

  async function undo() {
    const item = removed;
    setRemoved(null);
    await write(
      "insert into items (id, title, done, added_at) values (?, ?, ?, ?)",
      [item.id, item.title, item.done, item.added_at],
      \`Couldn't bring back "\${item.title}".\`,
    );
  }

  return (
    <main className="tp-stack">
      <header className="tp-row">
        <h1 className="tp-grow">Tracker</h1>
        {items.length > 0 ? (
          <span className="tp-meta">{open > 0 ? \`\${plural(open, "item", "items")} open\` : "All done"}</span>
        ) : null}
      </header>

      <form className="tp-row" onSubmit={add}>
        <input aria-label="New item" placeholder="Add an item" value={title} onChange={(e) => setTitle(e.target.value)} />
        <button type="submit" disabled={!title.trim()}><Icon name="plus" /> Add</button>
      </form>

      {/* One reserved place for what failed and what just happened. */}
      <div className="tp-stack" aria-live="polite">
        {error ? (
          <div className="tp-notice tp-row" data-tone="error">
            <Icon name="alert-circle" />
            <span className="tp-grow">Couldn't load your items.</span>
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
      {!loading && !error && items.length === 0 ? (
        <div className="tp-empty">
          <span className="tp-icon-tile" data-size="lg" data-tone="primary" aria-hidden="true"><Icon name="list" size={24} /></span>
          <p>Nothing here yet. Add the first item above.</p>
        </div>
      ) : null}

      <ul className="tp-list">
        {items.map((item) => (
          <li key={item.id}>
            <input
              type="checkbox"
              aria-label={\`Mark "\${item.title}" as done\`}
              checked={Boolean(item.done)}
              onChange={() => write("update items set done = 1 - done where id = ?", [item.id], \`Couldn't update "\${item.title}".\`)}
            />
            <span className="tp-grow" style={{ minWidth: 0 }}>
              <span style={oneLine} title={item.title}>{item.title}</span>
              <time className="tp-meta" dateTime={item.added_at} title={absolute.format(new Date(item.added_at))}>
                <Icon name="clock" size={16} /> Added {daysAgo(item.added_at)}
              </time>
            </span>
            <button
              type="button"
              className="tp-ghost tp-icon-button"
              aria-label={\`Remove "\${item.title}"\`}
              title="Remove"
              onClick={() => remove(item)}
            >
              <Icon name="trash" />
            </button>
          </li>
        ))}
      </ul>
    </main>
  );
}
`;

const MAIN_REPORT = `import { Chart, DataTable, MetricCard, Pane, SurfacePane } from "@turnpanel/app-sdk/react";

const rows = [
  { id: "r1", item: "API latency audit", status: "On track", score: 96 },
  { id: "r2", item: "Backup restore drill", status: "Needs review", score: 78 },
  { id: "r3", item: "Space quota sync", status: "On track", score: 94 },
];

export default function App() {
  return (
    <main className="tp-stack">
      <header>
        <h1>Report</h1>
        <p className="tp-meta">Updated by an agent. Replace this with what you found.</p>
      </header>
      <SurfacePane title="Weekly pulse" icon="📊" defaultLayout="tiled">
        <Pane title="Checks passed" icon="check-circle" span={4}>
          <MetricCard label="Completed" value={42} delta="+12%" tone="success" sparkline={[24, 30, 35, 42]} />
        </Pane>
        <Pane title="Needs attention" icon="warning" span={4}>
          <MetricCard label="Open flags" value={3} delta="-2" tone="warning" sparkline={[7, 6, 5, 3]} />
        </Pane>
        <Pane title="Reliability" icon="activity" span={4}>
          <MetricCard label="On track" value="94%" delta="+3%" tone="success" sparkline={[88, 90, 92, 94]} />
        </Pane>
        <Pane title="Throughput trend" icon="chart-line" span={7}>
          <Chart
            variant="area"
            categories={["Mon", "Tue", "Wed", "Thu", "Fri"]}
            series={[{ id: "checks", label: "Checks", values: [18, 26, 31, 38, 42] }]}
          />
        </Pane>
        <Pane title="Status mix" icon="chart-pie" span={5}>
          <Chart
            variant="donut"
            items={[
              { id: "ok", label: "On track", value: 39 },
              { id: "attn", label: "Needs review", value: 3 },
            ]}
          />
        </Pane>
        <Pane title="Details" icon="list" span={12}>
          <DataTable
            columns={[
              { key: "item", label: "Item" },
              {
                key: "status",
                label: "Status",
                render: (v) => (
                  <span className="tp-chip" data-tone={v === "On track" ? "success" : "warning"}>
                    {String(v)}
                  </span>
                ),
              },
              { key: "score", label: "Score", align: "end", mono: true },
            ]}
            rows={rows}
            filterKey="status"
          />
        </Pane>
      </SurfacePane>
    </main>
  );
}
`;

const MAIN_CALCULATOR = `import { MetricCard, Pane, SurfacePane, useStorage } from "@turnpanel/app-sdk/react";

export default function App() {
  const [a, setA] = useStorage("a", 1, { scope: "person" });
  const [b, setB] = useStorage("b", 2, { scope: "person" });
  const total = Number(a) + Number(b);
  return (
    <main className="tp-stack">
      <h1>Calculator</h1>
      <SurfacePane title="Inputs & result" icon="🧮" showLayoutToggle={false}>
        <Pane title="Values" span={7}>
          <div className="tp-stack">
            <div>
              <label htmlFor="a">First number</label>
              <input id="a" type="number" value={a} onChange={(e) => setA(Number(e.target.value))} />
            </div>
            <div>
              <label htmlFor="b">Second number</label>
              <input id="b" type="number" value={b} onChange={(e) => setB(Number(e.target.value))} />
            </div>
          </div>
        </Pane>
        <Pane title="Output" span={5}>
          <MetricCard label="Sum" value={total} tone="success" />
        </Pane>
      </SurfacePane>
    </main>
  );
}
`;

const INIT_TRACKER = `create table items (
  id integer primary key,
  title text not null,
  done integer not null default 0,
  added_at text not null default (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
`;

/** The files of a new app project. The id is the folder name and goes in the manifest. */
export function scaffold(
  template: AppTemplate,
  name: string,
  description: string,
): { appId: string; files: ScaffoldFile[] } {
  const appId = newId("app");
  const manifest = {
    id: appId,
    name,
    version: "0.1.0",
    description,
    runtime: "web",
    entry: "main.jsx",
    sdk: `^${SDK_VERSION}`,
    capabilities: template === "calculator" || template === "tracker" ? ["storage"] : [],
    views: [{ id: "main", title: name }],
  };
  const main = { blank: MAIN_BLANK, tracker: MAIN_TRACKER, report: MAIN_REPORT, calculator: MAIN_CALCULATOR }[
    template
  ];
  const files: ScaffoldFile[] = [
    { path: "manifest.json", content: `${JSON.stringify(manifest, null, 2)}\n` },
    { path: "main.jsx", content: main },
  ];
  if (template === "tracker") files.push({ path: "db/001_init.sql", content: INIT_TRACKER });
  return { appId, files };
}
