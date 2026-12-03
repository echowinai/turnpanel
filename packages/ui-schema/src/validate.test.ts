import { describe, expect, it } from "vitest";
import {
  applyPatch,
  checkOutcome,
  describeIssues,
  describeOutcome,
  parseInlineTags,
  SURFACE_LIMITS,
  type Surface,
  tagToSurface,
  unitProps,
  validateSurface,
} from "./index.js";

const choiceSurface: Surface = {
  version: 1,
  root: {
    type: "stack",
    children: [
      { type: "heading", text: "Ship when?" },
      {
        type: "choice",
        id: "when",
        name: "when",
        action: "ship",
        options: [
          { value: "fri", label: "Ship on Friday" },
          { value: "mon", label: "Ship on Monday" },
        ],
      },
    ],
  },
};

describe("validateSurface", () => {
  it("accepts a valid surface and counts units", () => {
    const r = validateSurface(choiceSurface);
    expect(r.ok).toBe(true);
    expect(r.stats).toEqual({ units: 3, depth: 2 });
  });

  it("requires exactly two panes in a columns layout", () => {
    const pane = { type: "column", children: [{ type: "text", text: "A pane" }] };
    for (const children of [undefined, [pane], [pane, pane, pane]]) {
      const result = validateSurface({ version: 1, root: { type: "columns", children } });
      expect(result).toMatchObject({
        ok: false,
        issues: [{ path: "root.children", message: "The columns layout needs 2 children." }],
      });
    }
    expect(validateSurface({ version: 1, root: { type: "columns", children: [pane, pane] } }).ok).toBe(true);
  });

  it("reports an unknown unit with the ones that exist", () => {
    const r = validateSurface({ version: 1, root: { type: "marquee" } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues[0]?.message).toContain("stack");
  });

  it("rejects unknown props, so there is nowhere to put a colour", () => {
    const r = validateSurface({ version: 1, root: { type: "text", text: "Hi", color: "red" } });
    expect(r.ok).toBe(false);
  });

  it("refuses depth over 12 and more than 500 units", () => {
    let deep: Record<string, unknown> = { type: "text", text: "x" };
    for (let i = 0; i < 12; i++) deep = { type: "stack", children: [deep] };
    const tooDeep = validateSurface({ version: 1, root: deep });
    expect(tooDeep.ok).toBe(false);
    if (!tooDeep.ok) expect(tooDeep.issues.some((i) => i.message.includes("nest at most 12"))).toBe(true);

    const rows = Array.from({ length: 10 }, () => ({
      type: "stack",
      children: Array.from({ length: 60 }, () => ({ type: "divider" })),
    }));
    const many = validateSurface({ version: 1, root: { type: "stack", children: rows } });
    expect(many.ok).toBe(false);
    if (!many.ok)
      expect(many.issues.some((i) => i.message.includes(`${SURFACE_LIMITS.maxUnits} units`))).toBe(true);
  });

  it("refuses duplicate ids and bad ids", () => {
    const r = validateSurface({
      version: 1,
      root: {
        type: "stack",
        children: [
          { type: "text", id: "a", text: "1" },
          { type: "text", id: "a", text: "2" },
          { type: "text", id: "Bad Id", text: "3" },
        ],
      },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues).toHaveLength(2);
  });

  it("checks bound paths exist", () => {
    const ok = validateSurface({
      version: 1,
      data: { who: "Priya Shah" },
      root: { type: "text", text: "$who" },
    });
    expect(ok.ok).toBe(true);
    const bad = validateSurface({ version: 1, data: {}, root: { type: "text", text: "$nope.here" } });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.issues).toHaveLength(1);
      expect(bad.issues[0]?.message).toContain("points at nothing");
    }
  });

  it("type-checks bound data, and $$ is a literal dollar sign", () => {
    const wrong = validateSurface({
      version: 1,
      data: { rows: "not rows" },
      root: { type: "table", columns: [{ key: "a", label: "A" }], rows: "$rows" },
    });
    expect(wrong.ok).toBe(false);
    const literal = validateSurface({ version: 1, root: { type: "text", text: "$$5.00" } });
    expect(literal.ok).toBe(true);
    if (literal.ok) expect(unitProps(literal.surface.root, literal.surface).text).toBe("$5.00");
  });

  it("restricts children: tabs hold sections, leaves hold nothing, no card in a card", () => {
    expect(
      validateSurface({ version: 1, root: { type: "tabs", children: [{ type: "text", text: "x" }] } }).ok,
    ).toBe(false);
    expect(
      validateSurface({ version: 1, root: { type: "text", text: "x", children: [{ type: "divider" }] } }).ok,
    ).toBe(false);
    expect(
      validateSurface({
        version: 1,
        root: { type: "card", children: [{ type: "card", children: [] }] },
      }).ok,
    ).toBe(false);
  });

  it("allows only https links, and no climbing paths", () => {
    expect(
      validateSurface({ version: 1, root: { type: "link", text: "x", href: "javascript:alert(1)" } }).ok,
    ).toBe(false);
    expect(
      validateSurface({ version: 1, root: { type: "link", text: "x", href: "https://example.org/a" } }).ok,
    ).toBe(true);
    expect(
      validateSurface({ version: 1, root: { type: "image", path: "/space/../etc/passwd", alt: "x" } }).ok,
    ).toBe(false);
  });

  it("a button needs exactly one of action, href, path or route", () => {
    expect(validateSurface({ version: 1, root: { type: "button", label: "Go" } }).ok).toBe(false);
    expect(
      validateSurface({ version: 1, root: { type: "button", label: "Go", action: "go", route: "/s/x" } }).ok,
    ).toBe(false);
    expect(validateSurface({ version: 1, root: { type: "button", label: "Go", action: "go" } }).ok).toBe(
      true,
    );
  });

  it("explains refusals in one message for the agent", () => {
    const r = validateSurface({ version: 1, root: { type: "marquee" } });
    if (!r.ok) expect(describeIssues(r.issues)).toContain("call ui.show again");
  });

  it("never throws on junk", () => {
    for (const junk of [null, 3, "x", [], { version: 2 }, { version: 1, root: 5 }]) {
      expect(validateSurface(junk).ok).toBe(false);
    }
  });
});

describe("trusted units", () => {
  it("validate like any unit and have their own outcomes", () => {
    const surface: Surface = {
      version: 1,
      root: {
        type: "stack",
        children: [
          { type: "secret", name: "WEATHER_KEY", label: "Weather API key", scope: "space" },
          {
            type: "approve",
            title: "Send the report",
            detail: "Emails 3 people",
            subject: "send report to priya@example.org",
          },
        ],
      },
    };
    expect(validateSurface(surface).ok).toBe(true);
    expect(checkOutcome(surface, { kind: "secret", saved: true, name: "WEATHER_KEY" }).ok).toBe(true);
    expect(checkOutcome(surface, { kind: "connect", cancelled: true }).ok).toBe(false);
    expect(describeOutcome(surface, { kind: "secret", saved: true, name: "WEATHER_KEY" })).toBe(
      "Saved the secret WEATHER_KEY.",
    );
    expect(
      validateSurface({ version: 1, root: { type: "secret", name: "lower", label: "x", scope: "space" } }).ok,
    ).toBe(false);
  });
});

describe("outcomes", () => {
  it("accepts only actions the surface offers", () => {
    expect(checkOutcome(choiceSurface, { kind: "action", action: "ship", value: "fri" }).ok).toBe(true);
    expect(checkOutcome(choiceSurface, { kind: "action", action: "ship", value: "tue" }).ok).toBe(false);
    expect(checkOutcome(choiceSurface, { kind: "action", action: "delete-everything" }).ok).toBe(false);
  });

  it("describes a choice in the person's words", () => {
    expect(describeOutcome(choiceSurface, { kind: "action", action: "ship", value: "fri" })).toBe(
      "Chose: Ship on Friday",
    );
  });

  it("checks a form's values against its named inputs", () => {
    const form: Surface = {
      version: 1,
      root: {
        type: "fields",
        children: [
          { type: "input", name: "email", label: "Email" },
          { type: "button", label: "Send", action: "send", submit: true },
        ],
      },
    };
    expect(validateSurface(form).ok).toBe(true);
    expect(
      checkOutcome(form, { kind: "form", action: "send", values: { email: "sam@example.org" } }).ok,
    ).toBe(true);
    expect(checkOutcome(form, { kind: "form", action: "send", values: { password: "x" } }).ok).toBe(false);
  });
});

describe("applyPatch", () => {
  const base: Surface = {
    version: 1,
    data: { done: 1 },
    root: {
      type: "stack",
      children: [
        { type: "progress", id: "p", label: "$label", value: 0.1 },
        { type: "text", id: "note", text: "Working" },
      ],
    },
  };
  const withLabel: Surface = { ...base, data: { label: "Syncing" } };

  it("merges props, data and removes units, leaving the original alone", () => {
    const r = applyPatch(withLabel, {
      data: { label: "Almost there" },
      units: { p: { value: 0.9 }, note: null },
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.surface.data).toEqual({ label: "Almost there" });
      expect(r.surface.root.children).toHaveLength(1);
      expect(r.surface.root.children?.[0]?.value).toBe(0.9);
    }
    expect(withLabel.root.children).toHaveLength(2);
  });

  it("refuses a patch that makes the surface invalid or names no unit", () => {
    expect(applyPatch(withLabel, { units: { p: { value: 4 } } }).ok).toBe(false);
    expect(applyPatch(withLabel, { units: { missing: { text: "x" } } }).ok).toBe(false);
  });
});

describe("inline tags", () => {
  it("parses the four tags", () => {
    const segs = parseInlineTags(
      'Done. <button route="/s/spc_x/jobs">Open jobs</button> <options><option>Yes</option><option>No</option></options> <image path="/space/a.png">A chart</image> <video path="/space/v.mp4" /> <app id="tracker" view="main" />',
    );
    const tags = segs.flatMap((s) => (s.kind === "tag" ? [s.tag.tag] : []));
    expect(tags).toEqual(["button", "options", "image", "video", "app"]);
  });

  it("keeps a long sign-in link as a button", () => {
    const href = `https://auth.example.org/authorize?scope=${"read+write+".repeat(400)}`;
    const segs = parseInlineTags(`<button href="${href}">Sign in</button>`);
    expect(segs[0]?.kind).toBe("tag");
  });

  it("leaves unknown, malformed, nested and code tags as text", () => {
    const text = [
      "<marquee>hi</marquee>",
      "<options><option>Only one</option></options>",
      '<button href="https://example.org"></button>',
      '`<button href="https://example.org">in code</button>`',
      "```\n<options><option>a</option><option>b</option></options>\n```",
    ].join("\n");
    const segs = parseInlineTags(text);
    expect(segs.every((s) => s.kind === "text")).toBe(true);
    expect(segs.map((s) => (s.kind === "text" ? s.text : "")).join("")).toBe(text);
  });

  it("turns a tag into the same surface ui.show would carry", () => {
    const segs = parseInlineTags("<options><option>A</option><option>B</option></options>");
    const tag = segs[0];
    if (tag?.kind !== "tag") throw new Error("expected a tag");
    const surface = tagToSurface(tag.tag);
    expect(validateSurface(surface).ok).toBe(true);
    expect(surface.root.type).toBe("choice");
  });

  it("turns an action tag into a button that runs it, which validates like any surface", () => {
    const seg = parseInlineTags('<action id="files.open" file="/work/plan.md" label="Show the plan" />')[0];
    if (seg?.kind !== "tag") throw new Error("expected a tag");
    const surface = tagToSurface(seg.tag);
    expect(surface.root).toEqual({
      type: "button",
      label: "Show the plan",
      run: { id: "files.open", params: { file: "/work/plan.md" } },
    });
    expect(validateSurface(surface).ok).toBe(true);
    const both = { type: "button", label: "Go", action: "go", run: { id: "home.open" } };
    expect(validateSurface({ version: 1, root: both }).ok).toBe(false);
  });

  it("reads a tag's text as written, and its attributes in either quotes", () => {
    const segs = parseInlineTags(
      [
        '<button path="/work/user_export.csv">Open user_export.csv</button>',
        "<button href='https://example.org/a'>See [docs] *now*</button>",
        "<options><option>snake_case</option><option>**bold**</option></options>",
        '<image path="/work/a_b.png">The a_b chart [draft]</image>',
      ].join("\n"),
    );
    expect(segs.flatMap((s) => (s.kind === "tag" ? [s.tag] : []))).toEqual([
      { tag: "button", label: "Open user_export.csv", target: { path: "/work/user_export.csv" } },
      { tag: "button", label: "See [docs] *now*", target: { href: "https://example.org/a" } },
      { tag: "options", options: ["snake_case", "**bold**"] },
      { tag: "image", path: "/work/a_b.png", caption: "The a_b chart [draft]" },
    ]);
  });

  it("makes a button whose target can't be used an inert one that says why", () => {
    const tags = parseInlineTags(
      [
        '<button href="javascript:alert(1)">Bad</button>',
        '<button href="http://localhost:3000">Local</button>',
        "<button>Nowhere</button>",
        '<button href="https://example.org" path="/work/a">Both</button>',
      ].join("\n"),
    ).flatMap((s) => (s.kind === "tag" ? [s.tag] : []));
    expect(tags.map((t) => (t.tag === "button" ? [t.label, t.target, Boolean(t.problem)] : t))).toEqual([
      ["Bad", null, true],
      ["Local", null, true],
      ["Nowhere", null, true],
      ["Both", null, true],
    ]);
    for (const tag of tags) {
      const surface = tagToSurface(tag);
      expect(validateSurface(surface).ok).toBe(true);
      expect(surface.root).not.toHaveProperty("href");
    }
    // Only an inert button may have no target.
    expect(validateSurface({ version: 1, root: { type: "button", label: "Go" } }).ok).toBe(false);
  });

  it("keeps a label starting with $ literal instead of reading data", () => {
    const [seg] = parseInlineTags('<button href="https://example.org/plans">$5 plan</button>');
    if (seg?.kind !== "tag") throw new Error("expected a tag");
    const checked = validateSurface(tagToSurface(seg.tag));
    expect(checked.ok && checked.surface.root.type === "button").toBe(true);
    expect(tagToSurface(seg.tag).root).toMatchObject({ label: "$$5 plan" });
  });

  it("requires 2 to 4 options", () => {
    const five = `<options>${"<option>x</option>".repeat(5)}</options>`;
    expect(parseInlineTags(five).every((s) => s.kind === "text")).toBe(true);
  });
});
