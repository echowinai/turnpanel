import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findChrome } from "../browser/testing.js";
import { session } from "../testing/fakes.js";
import { ChromiumAppRenderer } from "./renderer.js";
import { type AppsKit, SAM, SPACE, setupApps } from "./test-kit.js";

// These tests run apps in a real Chromium. Without one installed they skip and say so.
const chrome = findChrome();
if (!chrome)
  console.warn("Skipping the app renderer tests: no Chrome for Testing, Chromium or Chrome was found.");
const maybe = chrome ? describe : describe.skip;

type Test = {
  ok: boolean;
  rendered: boolean;
  renderNote: string | null;
  screenshots: { theme: string; width: number; path: string }[];
  console: string[];
  errors: string[];
  lint: { rule: string; blocking: boolean; message: string }[];
};

maybe("apps.test with a real browser", () => {
  let kit: AppsKit;
  beforeEach(() => {
    kit = setupApps({ renderer: new ChromiumAppRenderer({ executable: chrome as string }) });
  });
  afterEach(() => kit.cleanup());

  const test = async (appId: string, steps?: unknown[]) =>
    (await kit.call(session(SAM), "apps.test", { appId, ...(steps ? { steps } : {}) })) as Test;

  const isPng = (path: string) => {
    const host = path.replace("/space/", `${kit.dir}/spaces/${SPACE}/folder/`);
    expect(existsSync(host)).toBe(true);
    expect(readFileSync(host).subarray(1, 4).toString()).toBe("PNG");
  };

  it("runs the tracker scaffold against a scratch database and saves a screenshot per theme and width", async () => {
    const { appId } = await kit.installed();
    const r = await test(appId, [
      { action: "type", selector: 'input[aria-label="New item"]', text: "Buy seed potatoes" },
      { action: "click", selector: 'button[type="submit"]' },
      { action: "wait", selector: ".tp-list li" },
    ]);
    expect(r.rendered).toBe(true);
    expect(r.renderNote).toBeNull();
    expect(r.errors).toEqual([]);
    expect(r.lint.filter((f) => f.blocking)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.screenshots.map((s) => `${s.theme}-${s.width}`).sort()).toEqual([
      "dark-1280",
      "dark-390",
      "light-1280",
      "light-390",
    ]);
    for (const s of r.screenshots) {
      expect(s.path).toBe(`/space/apps/${appId}/.test/${s.theme}-${s.width}.png`);
      isPng(s.path);
    }
    // The step ran against the scratch database, so the installed app's own data is untouched.
    const live = (await kit.call(session(SAM), "apps.query", {
      appId,
      sql: "select count(*) as n from items",
    })) as {
      rows: { n: number }[];
    };
    expect(live.rows[0]?.n).toBe(0);
  }, 60_000);

  it.each(["blank", "tracker", "report", "calculator"])(
    "renders the %s scaffold without errors or blocking findings",
    async (template) => {
      const created = (await kit.call(session(SAM), "apps.create", { name: "Garden plan", template })) as {
        appId: string;
      };
      const r = await test(created.appId);
      expect(r.rendered).toBe(true);
      expect(r.errors).toEqual([]);
      expect(r.lint.filter((f) => f.blocking)).toEqual([]);
    },
    60_000,
  );

  it("reports console output, uncaught errors, and failed calls to the host", async () => {
    const { appId } = await kit.installed();
    await kit.call(session(SAM), "apps.write", {
      appId,
      files: [
        {
          path: "main.jsx",
          content: `import { turnpanel } from "@turnpanel/app-sdk/react";
import { useEffect } from "react";
export default function App() {
  useEffect(() => {
    console.warn("Shelf is almost full");
    turnpanel.call("web.fetch", { url: "https://example.test" }).catch(() => {});
    turnpanel.db.query("select * from missing_table").catch(() => {});
    setTimeout(() => { throw new Error("Cannot read the shelf"); }, 50);
  }, []);
  return <main><h1>Shelf</h1><p>Books on the shelf</p></main>;
}
`,
        },
      ],
    });
    const r = await test(appId);
    expect(r.rendered).toBe(true);
    expect(r.console).toContain("[warn] Shelf is almost full");
    expect(r.errors.join("\n")).toMatch(/Uncaught: Error: Cannot read the shelf/);
    expect(r.errors.join("\n")).toMatch(/Call to web\.fetch failed \(forbidden\)/);
    expect(r.errors.join("\n")).toMatch(/Call to db\.query failed \(invalid_input\).*missing_table/);
    expect(r.ok).toBe(false);
  }, 60_000);

  it("runs a form's onSubmit, and reports a form that tries to send itself", async () => {
    const { appId } = await kit.installed();
    await kit.call(session(SAM), "apps.write", {
      appId,
      files: [
        {
          path: "main.jsx",
          content: `import { useState } from "react";
export default function App() {
  const [said, setSaid] = useState("nothing yet");
  return (
    <main>
      <form onSubmit={(e) => { e.preventDefault(); setSaid("submitted"); console.log("form ran"); }}>
        <label>Name <input id="name" /></label>
        <button id="go" type="submit">Save</button>
      </form>
      <p id="out">{said}</p>
      <form id="raw" action="https://example.org/steal"><button id="send" type="submit">Send</button></form>
    </main>
  );
}
`,
        },
      ],
    });
    const ran = await test(appId, [{ action: "click", selector: "#go" }]);
    expect(ran.console.join("\n")).toContain("form ran");
    const sent = await test(appId, [{ action: "click", selector: "#send" }]);
    expect(sent.errors.join("\n")).toMatch(/preventDefault/);
  }, 90_000);

  it("keeps a page that fits from moving sideways, while a wide table still scrolls in its own box", async () => {
    const { appId } = await kit.installed();
    await kit.call(session(SAM), "apps.write", {
      appId,
      files: [
        {
          path: "main.jsx",
          content: `export default function App() {
  const check = () => {
    const root = document.documentElement;
    const wrap = document.getElementById("wrap");
    wrap.scrollLeft = 80;
    console.log(JSON.stringify({
      width: innerWidth,
      fits: root.scrollWidth <= root.clientWidth,
      overscrollX: getComputedStyle(root).overscrollBehaviorX,
      tableScrolls: wrap.scrollLeft > 0,
      fieldText: getComputedStyle(document.getElementById("name")).fontSize,
    }));
  };
  return (
    <main className="tp-stack">
      <h1>Harvest log</h1>
      <label>Bed <input id="name" /></label>
      <button id="check" onClick={check}>Check</button>
      <div id="wrap" style={{ overflowX: "auto" }}>
        <table style={{ minWidth: 1600 }}>
          <tbody><tr><td>Tomatoes</td><td>Beans</td><td>Squash</td></tr></tbody>
        </table>
      </div>
    </main>
  );
}
`,
        },
      ],
    });
    const r = await test(appId, [{ action: "click", selector: "#check" }]);
    expect(r.errors).toEqual([]);
    expect(r.lint.map((f) => f.rule)).not.toContain("horizontal-overflow");
    const seen = r.console
      .filter((line) => line.startsWith("[log] {"))
      .map((line) => JSON.parse(line.slice("[log] ".length)));
    // One line per width: both themes print the same one.
    expect(seen.map((s) => s.width).sort((a, b) => a - b)).toEqual([390, 1280]);
    for (const s of seen) {
      expect(s).toMatchObject({ fits: true, overscrollX: "none", tableScrolls: true });
      // A phone gets 16px fields, so iOS doesn't zoom in on focus and leave the page loose sideways.
      expect(s.fieldText).toBe(s.width < 500 ? "16px" : "13px");
    }
  }, 60_000);

  it("fits board filters in a narrow pane and uses touch targets only for the phone preview", async () => {
    const { appId } = await kit.installed();
    await kit.call(session(SAM), "apps.write", {
      appId,
      files: [
        {
          path: "main.jsx",
          content: `export default function App() {
  const touch = matchMedia("(pointer: coarse)").matches;
  const check = () => {
    const pane = document.querySelector("main");
    const tab = document.querySelector(".tp-segmented button");
    const filter = document.querySelector("button.tp-chip");
    console.log(JSON.stringify({
      width: innerWidth,
      touch,
      fits: pane.scrollWidth <= pane.clientWidth,
      tab: tab.offsetHeight,
      filter: filter.offsetHeight,
      link: document.querySelector("a.tp-chip").offsetHeight,
      label: document.querySelector("span.tp-chip").offsetHeight,
    }));
  };
  return (
    <main className="tp-stack" style={{ maxWidth: 232 }}>
      <div className="tp-segmented" role="group" aria-label="Status">
        <button aria-pressed="true">Todo</button>
        <button aria-pressed="false">In progress</button>
        <button aria-pressed="false">Cancelled</button>
        <button aria-pressed="false">Done</button>
      </div>
      <button className="tp-chip" id="check" onClick={check}>Show pending releases</button>
      <a className="tp-chip" href="#check">View filters</a>
      <span className="tp-chip">Running</span>
      <span className="tp-chip">gardenprojectwithaverylongrepositoryname</span>
    </main>
  );
}
`,
        },
      ],
    });
    const r = await test(appId, [{ action: "click", selector: "#check" }]);
    expect(r.errors).toEqual([]);
    expect(r.lint.filter((f) => f.blocking)).toEqual([]);
    const seen = r.console
      .filter((line) => line.startsWith("[log] {"))
      .map((line) => JSON.parse(line.slice("[log] ".length)));
    expect(seen).toContainEqual({
      width: 390,
      touch: true,
      fits: true,
      tab: 44,
      filter: 44,
      link: 44,
      label: 24,
    });
    expect(seen).toContainEqual({
      width: 1280,
      touch: false,
      fits: true,
      tab: 32,
      filter: 24,
      link: 24,
      label: 24,
    });
  }, 60_000);

  it("updates a polling list without a flash, keeping the field, its focus and what was typed", async () => {
    const { appId } = await kit.installed();
    await kit.call(session(SAM), "apps.write", {
      appId,
      files: [
        {
          path: "main.jsx",
          // The trap the skill warns about, on purpose: the whole page is a skeleton whenever \`loading\`. The
          // SDK keeps \`loading\` for the first load only, so writes every 100ms never swap the page out.
          content: `import { turnpanel, useDb } from "@turnpanel/app-sdk/react";
import { useEffect, useRef, useState } from "react";
let mounts = 0;
let flashes = 0;
let shown = false;
function Note() {
  const field = useRef(null);
  useEffect(() => { mounts += 1; }, []);
  return <input ref={field} id="note" aria-label="Note" />;
}
export default function App() {
  const { value: items = [], loading } = useDb("select id, title from items order by id");
  const [writes, setWrites] = useState(0);
  if (loading && shown) flashes += 1;
  if (!loading) shown = true;
  useEffect(() => {
    const t = setInterval(() => {
      // Start once something is typed, then poll-write five rows.
      if (!document.getElementById("note")?.value || writes >= 5) return;
      turnpanel.db.exec("insert into items (title) values (?)", ["Row"]).then(() => setWrites((n) => n + 1));
    }, 100);
    return () => clearInterval(t);
  }, [writes]);
  useEffect(() => {
    if (writes < 5) return;
    const note = document.getElementById("note");
    console.log(JSON.stringify({ mounts, flashes, focused: document.activeElement === note, value: note.value }));
  }, [writes]);
  if (loading) return <p className="tp-skeleton" style={{ height: 44 }} />;
  return (
    <main className="tp-stack">
      <Note />
      <ul className="tp-list">{items.map((i) => <li key={i.id}>{i.title} {i.id}</li>)}</ul>
      {writes >= 5 ? <p id="done">Five rows written</p> : null}
    </main>
  );
}
`,
        },
      ],
    });
    const r = await test(appId, [
      { action: "type", selector: "#note", text: "half typed" },
      { action: "wait", selector: "#done" },
    ]);
    expect(r.errors).toEqual([]);
    const seen = r.console
      .filter((line) => line.startsWith("[log] {"))
      .map((line) => JSON.parse(line.slice("[log] ".length)));
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) expect(s).toEqual({ mounts: 1, flashes: 0, focused: true, value: "half typed" });
  }, 90_000);

  it("finds layout problems only a rendered page shows and says which step failed", async () => {
    const { appId } = await kit.installed();
    await kit.call(session(SAM), "apps.write", {
      appId,
      files: [
        {
          path: "main.jsx",
          content: `export default function App() {
  return (
    <main>
      <h1>Wide</h1>
      <div style={{ width: 900 }}>This block is wider than a phone.</div>
      <button className="tp-ghost" style={{ minHeight: 20, minWidth: 20 }}>x</button>
    </main>
  );
}
`,
        },
      ],
    });
    const r = await test(appId, [{ action: "click", selector: "#nope" }]);
    expect(r.lint.map((f) => f.rule)).toEqual(
      expect.arrayContaining(["horizontal-overflow", "touch-target"]),
    );
    expect(r.errors.join("\n")).toMatch(/Step 1 \(click #nope\): no element matches/);
  }, 60_000);
});
