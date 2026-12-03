import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { appTools } from "@turnpanel/api";
import { iconNames } from "@turnpanel/app-sdk/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hostStylesheet } from "./base-stylesheet.js";
import { buildApp } from "./build.js";
import { lintSource } from "./lint.js";
import { appManifest } from "./manifest.js";
import { scaffold } from "./scaffold.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-scaffold-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe.each(appTools.APP_TEMPLATES)("the %s scaffold", (template) => {
  it("builds, and follows the design language: no lint findings at all", async () => {
    const { files } = scaffold(template, "Fixture", "A fixture");
    for (const f of files) {
      mkdirSync(dirname(join(dir, f.path)), { recursive: true });
      writeFileSync(join(dir, f.path), f.content);
    }
    const manifest = appManifest.parse(
      JSON.parse(files.find((f) => f.path === "manifest.json")?.content ?? ""),
    );
    const out = await buildApp(dir, manifest);
    expect(out.ok).toBe(true);
    expect(lintSource(files.map((f) => ({ path: f.path, text: f.content })))).toEqual([]);
    // Plain markup and the base stylesheet's classes: no CSS of its own, no colours or fonts written out.
    expect(files.some((f) => f.path.endsWith(".css"))).toBe(false);
    const main = files.find((f) => f.path === "main.jsx")?.content ?? "";
    expect(main).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(|font-family/i);
  });
});

describe("updates without flicker", () => {
  const skill = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "skills", "builtin", "build-apps", "SKILL.md"),
    "utf8",
  );

  it("is a rule in the build-apps skill, with a pattern that builds and lints clean", async () => {
    expect(skill).toMatch(/\*\*Update in place; never replace the page\.\*\*/);
    const section = skill.slice(skill.indexOf("## Updates without flicker"));
    expect(section).toMatch(/`loading` is true only before the first answer/);
    const example = /```jsx\n([\s\S]*?)```/.exec(section)?.[1] ?? "";
    expect(example).toMatch(/key=\{o\.id\}/);
    expect(example).toMatch(/\{ every: \d+ \}/);
    writeFileSync(join(dir, "main.jsx"), example);
    const manifest = appManifest.parse({
      id: "app_01m6b0r3dmyq0a9fhv5t08dsvw",
      name: "Orders",
      version: "0.1.0",
      runtime: "web",
      entry: "main.jsx",
      sdk: "^1.0.0",
      capabilities: ["storage"],
      views: [{ id: "main", title: "Orders" }],
    });
    const out = await buildApp(dir, manifest);
    expect(out.ok).toBe(true);
    expect(lintSource([{ path: "main.jsx", text: example }])).toEqual([]);
  });

  it("is what the tracker scaffold does: rows keyed by id, the skeleton only where the rows go", () => {
    const main =
      scaffold("tracker", "Fixture", "A fixture").files.find((f) => f.path === "main.jsx")?.content ?? "";
    expect(main).toMatch(/<li key=\{item\.id\}>/);
    expect(main).not.toMatch(/if \(loading\) return/);
    expect(main).toMatch(/\{loading \? \(\s*<ul className="tp-list" aria-hidden="true">[\s\S]*?tp-skeleton/);
  });
});

describe("the build-apps skill", () => {
  const folder = join(dirname(fileURLToPath(import.meta.url)), "..", "skills", "builtin", "build-apps");
  const skill = readFileSync(join(folder, "SKILL.md"), "utf8");

  it("has the sections the lint's findings name, and every reference it links to", () => {
    for (const name of ["Craft", "States", "Visual anchors", "Updates without flicker"]) {
      expect(skill).toMatch(new RegExp(`^## ${name}$`, "m"));
    }
    const links = [...skill.matchAll(/\]\((references\/[\w-]+\.md)\)/g)].map((m) => m[1] ?? "");
    expect(new Set(links)).toEqual(
      new Set(["product", "states", "craft", "motion", "review"].map((n) => `references/${n}.md`)),
    );
    for (const link of links) expect(readFileSync(join(folder, link), "utf8")).toMatch(/^# /);
  });

  it("has a complete example that builds and lints clean", async () => {
    const section = skill.slice(skill.indexOf("## Example"), skill.indexOf("## Updates without flicker"));
    const example = /```jsx\n([\s\S]*?)```/.exec(section)?.[1] ?? "";
    for (const part of [
      /tp-skeleton/,
      /tp-empty/,
      /data-tone="error"/,
      /reload/,
      /Undo/,
      /key=\{book\.id\}/,
      /<Icon name="trash" \/>/,
      /tp-icon-tile/,
    ]) {
      expect(example).toMatch(part);
    }
    writeFileSync(join(dir, "main.jsx"), example);
    const manifest = appManifest.parse({
      id: "app_01m6b0r3dmyq0a9fhv5t08dsvw",
      name: "Reading list",
      version: "0.1.0",
      runtime: "web",
      entry: "main.jsx",
      sdk: "^1.0.0",
      capabilities: ["storage"],
      views: [{ id: "main", title: "Reading list" }],
    });
    expect((await buildApp(dir, manifest)).ok).toBe(true);
    expect(lintSource([{ path: "main.jsx", text: example }])).toEqual([]);
  });

  it("anchors with visuals: it lists the whole built-in icon set and keeps no old rule against emoji or icons", () => {
    const anchors = skill.slice(skill.indexOf("## Visual anchors"), skill.indexOf("## States"));
    const listed = /\*\*Names\*\*[^\n]*/.exec(anchors)?.[0] ?? "";
    const names = [...listed.matchAll(/`([a-z-]+)`/g)].map((m) => m[1]).filter((n) => n !== "iconNames");
    expect(new Set(names)).toEqual(new Set(iconNames));
    const all = [
      skill,
      ...["product", "states", "craft", "motion", "review"].map((n) =>
        readFileSync(join(folder, "references", `${n}.md`), "utf8"),
      ),
    ].join("\n");
    for (const old of [
      /words first/i,
      /no emoji/i,
      /emoji-in-control/,
      /meaningless icons/i,
      /emoji everywhere/i,
    ]) {
      expect(all).not.toMatch(old);
    }
    expect(all).not.toMatch(/\u2014/);
  });

  it("documents only classes the base stylesheet defines, with category tints of 7 to 12 percent", () => {
    const css = hostStylesheet();
    const documented = new Set([...skill.matchAll(/`(tp-[a-z-]+)`/g)].map((m) => m[1] ?? ""));
    for (const name of ["tp-icon", "tp-icon-button", "tp-icon-tile", "tp-avatar", "tp-emoji"]) {
      expect(documented.has(name), name).toBe(true);
    }
    for (const name of documented) expect(css, name).toMatch(new RegExp(`\\.${name}(?![\\w-])`));
    const tiles = [
      ...css.matchAll(
        /\.tp-icon-tile\[data-tone="\w+"\] \{ background: color-mix\(in oklab, var\(--tp-color-[\w-]+\) (\d+)%/g,
      ),
    ];
    expect(tiles).toHaveLength(7);
    for (const t of tiles) {
      expect(Number(t[1])).toBeGreaterThanOrEqual(7);
      expect(Number(t[1])).toBeLessThanOrEqual(12);
    }
  });
});
