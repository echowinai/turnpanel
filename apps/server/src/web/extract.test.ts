import { describe, expect, it } from "vitest";
import { extractPage } from "./extract.js";

const para =
  "Spring planting begins when the soil warms. Sam Rivera keeps a log of the dates each year, and the notes show that the first frost has moved later by about a week since the garden began.";
const page = `<!doctype html><html><head><title>Garden notes | Example Garden Club</title>
<meta charset="utf-8"><style>.x{color:red}</style><script>window.track = 1</script></head>
<body><nav><a href="/">Home</a> <a href="/about">About</a></nav>
<article><h1>Garden notes</h1>
<p>${para}</p><p>${para}</p>
<h2>What to plant</h2>
<ul><li>Peas</li><li>Spinach</li></ul>
<p>Read the <a href="/guides/frost">frost guide</a> or run <code>plan --week 12</code>.</p>
<pre><code>row 1: peas
row 2: spinach</code></pre>
<script>alert("hostile")</script>
</article><footer>Copyright Example Garden Club</footer></body></html>`;

describe("extractPage", () => {
  it("reduces a page to its article as Markdown", () => {
    const out = extractPage(page, "https://garden.example.org/notes", "markdown");
    expect(out.title).toContain("Garden notes");
    expect(out.content).toContain("# Garden notes");
    expect(out.content).toContain("## What to plant");
    expect(out.content).toMatch(/^- +Peas$/m);
    expect(out.content).toContain("[frost guide](https://garden.example.org/guides/frost)");
    expect(out.content).toContain("`plan --week 12`");
    expect(out.content).toContain("```");
    expect(out.content).not.toContain("alert(");
    expect(out.content).not.toContain("window.track");
    expect(out.content).not.toContain("Copyright");
    expect(out.needsScript).toBe(false);
  });

  it("gives plain text and HTML on request", () => {
    expect(extractPage(page, "https://garden.example.org/notes", "text").content).not.toMatch(/[<#]/);
    expect(extractPage(page, "https://garden.example.org/notes", "html").content).toContain("<h2");
  });

  it("falls back to the body for a page that isn't an article", () => {
    const out = extractPage(
      "<html><body><h1>Status</h1><p>All systems normal.</p></body></html>",
      "https://x.example.org/",
      "markdown",
    );
    expect(out.content).toContain("All systems normal.");
  });

  it("notices a page that is only a script", () => {
    const out = extractPage(
      '<html><body><div id="app"></div><script src="/app.js"></script></body></html>',
      "https://x.example.org/",
      "markdown",
    );
    expect(out.needsScript).toBe(true);
  });
});
