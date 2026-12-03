import { describe, expect, it } from "vitest";
import { lintSource } from "./lint.js";

const css = (text: string) => lintSource([{ path: "style.css", text }]);
const rules = (text: string) => css(text).map((f) => f.rule);

describe("design lint: tokens", () => {
  it("flags hard-coded colours in CSS, and points at the skill without blocking", () => {
    const found = css("h1 { color: #ff0000; background: rgb(0 0 0 / 50%); border-color: red; }");
    expect(found.map((f) => f.rule)).toEqual(["off-token-colour", "off-token-colour", "off-token-colour"]);
    expect(found.every((f) => !f.blocking && f.message.includes("build-apps"))).toBe(true);
  });

  it("accepts token colours, mixes of tokens and transparent", () => {
    expect(
      rules(
        "a { color: var(--tp-color-primary-ink); background: color-mix(in oklab, var(--tp-color-accent) 12%, var(--tp-color-sheet)); border-color: transparent; } #add { margin: 0; }",
      ),
    ).toEqual([]);
  });

  it("flags fonts outside the tokens but not token fonts or inherit", () => {
    expect(rules("p { font-family: Georgia, serif; }")).toEqual(["off-token-font"]);
    expect(rules("p { font-family: var(--tp-font-mono); } b { font-family: inherit; }")).toEqual([]);
  });

  it("flags CSS and JSX that reach for the network", () => {
    expect(rules('@import url("https://fonts.example.com/x.css");')).toContain("network");
    const jsx = lintSource([
      {
        path: "main.jsx",
        text: 'export default () => <main><script src="https://cdn.example.com/a.js" />{fetch("https://api.example.com/x")}</main>;',
      },
    ]);
    expect(jsx.filter((f) => f.rule === "network")).toHaveLength(2);
  });

  it("flags hard-coded colours and fonts in JSX", () => {
    const found = lintSource([
      {
        path: "main.jsx",
        text: `export default () => <main style={{ color: "#333", fontFamily: "Arial" }}><svg><path fill="#0af" stroke="currentColor" /></svg></main>;`,
      },
    ]);
    expect(found.map((f) => f.rule).sort()).toEqual([
      "off-token-colour",
      "off-token-colour",
      "off-token-font",
    ]);
  });
});

describe("design lint: layout", () => {
  it("warns about widths in vw, which push the page past its frame, without blocking", () => {
    const found = css(".board { width: 100vw; } .bleed { min-width: calc(100vw - 2rem); }");
    expect(found.map((f) => f.rule)).toEqual(["viewport-width", "viewport-width"]);
    expect(found.every((f) => !f.blocking)).toBe(true);
    const jsx = lintSource([
      { path: "main.jsx", text: `export default () => <main style={{ width: "100vw" }} />;` },
    ]);
    expect(jsx.map((f) => f.rule)).toEqual(["viewport-width"]);
  });

  it("leaves caps in vw, heights in vh and plain percentages alone", () => {
    expect(rules(".sheet { max-width: min(40rem, 90vw); min-height: 100vh; width: 100%; }")).toEqual([]);
  });
});

describe("design lint: updates without flicker", () => {
  const jsx = (text: string) => lintSource([{ path: "main.jsx", text }]).filter((f) => f.rule === "flicker");

  it("flags lists keyed at random, and HTML set by hand, without blocking", () => {
    const found = jsx(
      "rows.map((r) => <li key={Math.random()} />); rows.map((r) => <li key={crypto.randomUUID()} />); el.innerHTML = html;",
    );
    expect(found).toHaveLength(3);
    expect(found.every((f) => !f.blocking && f.message.includes("Updates without flicker"))).toBe(true);
  });

  it("accepts lists keyed by id or position, and reading innerHTML", () => {
    expect(
      jsx("rows.map((r, i) => <li key={r.id}>{r.t}<b key={i} /></li>); if (el.innerHTML === '') {}"),
    ).toEqual([]);
  });
});

describe("design lint: craft", () => {
  const jsx = (text: string) => lintSource([{ path: "main.jsx", text }]);

  it("flags filler copy, without blocking", () => {
    const found = jsx("export default () => <main><p>Lorem ipsum dolor sit amet</p></main>;");
    expect(found.map((f) => f.rule)).toEqual(["placeholder-copy", "placeholder-copy"]);
    expect(found.every((f) => !f.blocking && f.message.includes("build-apps"))).toBe(true);
  });
});

describe("design lint: visual anchors", () => {
  const anchors = (text: string) =>
    lintSource([{ path: "main.jsx", text }]).map(
      (f) => `${f.rule}@${f.message.split(" ")[0]?.split(":")[1]}`,
    );

  it("accepts emoji and icons used as anchors beside words", () => {
    expect(
      anchors(`export default () => <main>
        <h1><span className="tp-emoji" aria-hidden="true">🏃</span> Habits</h1>
        <button type="submit"><Icon name="plus" /> Add habit</button>
        <button type="button" onClick={() => pick("🔥")} aria-label="React with fire" title="Fire">🔥</button>
        <button type="button" className="tp-icon-button" aria-label="Delete" title="Delete"><Icon name="trash" /></button>
        <button type="button" className="tp-icon-button"><Icon name="more" label="More actions" /></button>
        <button type="button"><svg width="20" height="20" aria-label="Close"><path stroke="currentColor" fill="none" d="M0 0" /></svg></button>
        <button type="button">{/* 🗑 was here */}Remove {count}</button>
        <p>Streak 🔥🔥 is fine in content</p>
        <span className="tp-icon-tile" data-tone="success"><Icon name="flame" size={24} /></span>
        <p>© 2026 Fictional Ltd</p>
      </main>;`),
    ).toEqual([]);
  });

  it("flags an emoji as an action's only label, several emoji in one control or heading, and emoji in errors", () => {
    const found = lintSource([
      {
        path: "main.jsx",
        text: `export default () => <main>
        <button type="button" onClick={() => remove(row)}>🗑️</button>
        <button type="submit">🚀 Launch 🎉</button>
        <h2>🌱 Garden 🌻</h2>
        <p className="tp-notice" data-tone="error">Couldn't save ⚠️</p>
        <div role="alert">Saved 🎉</div>
        <button type="button">👍🏽</button>
      </main>;`,
      },
    ]);
    expect(found.map((f) => `${f.rule}@${f.message.split(" ")[0]}`)).toEqual([
      "emoji-only-control@main.jsx:2",
      "several-emoji@main.jsx:3",
      "several-emoji@main.jsx:4",
      "emoji-in-error@main.jsx:5",
      "emoji-in-error@main.jsx:6",
      "emoji-only-control@main.jsx:7",
    ]);
    expect(found.every((f) => !f.blocking && f.message.includes("Visual anchors"))).toBe(true);
  });

  it("blocks an icon-only button with no accessible name", () => {
    const found = lintSource([
      {
        path: "main.jsx",
        text: `export default () => <main>
        <button type="button" className="tp-icon-button" onClick={() => remove(row)}><Icon name="trash" /></button>
        <button type="button"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M0 0" /></svg></button>
      </main>;`,
      },
    ]);
    expect(found.map((f) => `${f.rule}@${f.message.split(" ")[0]}`)).toEqual([
      "unnamed-control@main.jsx:2",
      "unnamed-control@main.jsx:3",
    ]);
    expect(found.every((f) => f.blocking)).toBe(true);
  });

  it("flags icons off the 16/20/24 scale, in JSX and in CSS", () => {
    expect(
      anchors(`<Icon name="star" size={18} /><Icon name="star" size={16} />
        <svg className="tp-icon" width="14" height="14" viewBox="0 0 24 24" />
        <svg width={20} height={20} viewBox="0 0 24 24" />
        <svg viewBox="0 0 400 200" width="400" height="200" />`),
    ).toEqual(["icon-size@1", "icon-size@2"]);
    expect(
      rules(
        ".nav .tp-icon { width: 22px; height: 22px; } .tp-icon-tile { width: 40px; } .tp-icon { width: 16px; }",
      ),
    ).toEqual(["icon-size", "icon-size"]);
  });

  it("flags icons painted in anything but currentColor, and leaves charts alone", () => {
    expect(
      anchors(`<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--tp-color-primary)"><path d="M0 0" /></svg>
        <svg className="tp-icon" viewBox="0 0 24 24"><path style={{ fill: "var(--tp-color-accent)" }} d="M0 0" /></svg>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M0 0" /></svg>
        <svg viewBox="0 0 400 200" width="400" height="200"><path stroke="var(--tp-color-primary)" d="M0 0" /></svg>`),
    ).toEqual(["icon-colour@1", "icon-colour@2"]);
  });
});

describe("design lint: states", () => {
  const rules = (text: string) => lintSource([{ path: "main.jsx", text }]).map((f) => f.rule);

  it("flags a data-backed list with no empty state and data with no error state", () => {
    expect(
      rules(`const { value: rows = [] } = useDb("select * from habits");
        rows.map((h) => <li key={h.id}>{h.name}</li>);
        turnpanel.db.exec("delete from habits");`),
    ).toEqual(["missing-empty-state", "missing-error-state"]);
    expect(rules(`async function save() { await turnpanel.call("apps.x.y", {}); }`)).toEqual([
      "missing-error-state",
    ]);
  });

  it("accepts an empty state and an error shown anywhere in the app", () => {
    const files = [
      {
        path: "main.jsx",
        text: `const { value: rows = [], error } = useDb("select * from habits");
          export default () => <ul>{rows.map((h) => <Row key={h.id} habit={h} />)}</ul>;`,
      },
      { path: "empty.jsx", text: `export const Empty = () => <p className="tp-empty">No habits yet.</p>;` },
    ];
    expect(lintSource(files)).toEqual([]);
    expect(
      rules(`const { value: rows = [] } = useDb("q");
        try { await turnpanel.db.exec("q"); } catch (e) { setProblem(e); }
        {rows.length === 0 ? null : rows.map((r) => (<li key={r.id} />))}`),
    ).toEqual([]);
  });

  it("leaves apps without data alone, and lists of static options", () => {
    expect(rules(`const kinds = ["a", "b"]; kinds.map((k) => <li key={k}>{k}</li>);`)).toEqual([]);
    expect(
      rules(`const { value: people = [], error } = usePeople(); people.map((p) => <option key={p.id} />);`),
    ).toEqual([]);
  });
});
