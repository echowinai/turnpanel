import { screen } from "@testing-library/react";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppSummary } from "../apps/AppCard";
import { SpaceAppGrid } from "../spaces/SpaceAppGrid";
import { findChrome, uiStylesheet } from "../testing/chrome";
import { marketing, owner } from "../testing/fixtures";
import { renderPage } from "../testing/harness";

// A tile's label takes a second line when the tile is wide enough, and that line has to stay inside the tile with
// room under it, at every panel width. Measured in a real Chromium with the UI's real stylesheet, since jsdom has
// no layout. Without a browser installed these skip and say so.

const chrome = findChrome();
if (!chrome)
  console.warn("Skipping the app tile layout tests: no Chrome for Testing, Chromium or Chrome was found.");
const maybe = chrome ? describe : describe.skip;

const app = (id: string, name: string): AppSummary => ({
  id,
  name,
  description: "",
  version: "1",
  status: "installed",
  enabled: true,
  capabilities: [],
  views: [],
  problem: null,
});
const TWO_LINES = "Garden planner";
const TOO_LONG = "Seasonal seed catalogue and supplier directory";
const apps = [app("app_garden", TWO_LINES), app("app_seeds", TOO_LONG), app("app_notes", "Notes")];

/** The tile width from which labels get a second line: 4.125rem inside its 1px border. */
const TWO_LINE_TILE = 68;

async function gridMarkup(): Promise<string> {
  renderPage(
    <SpaceAppGrid
      spaceId={marketing.id}
      personId={owner.id}
      desktop={false}
      terminal={false}
      apps={apps}
      open
      toggle={() => {}}
      fill
      appMenu={() => () => []}
      home={(id) => id === "app_garden"}
      more={undefined}
      renderJobs={() => null}
    />,
    { route: "/spaces/:spaceId/*", path: `/spaces/${marketing.id}/apps/app_garden` },
  );
  const selected = await screen.findByRole("link", { name: `${TWO_LINES}, Home app` });
  expect(selected.getAttribute("aria-current")).toBe("page");
  // The full name stays the accessible name however the visible label is cut.
  expect(screen.getByRole("link", { name: TOO_LONG })).toBeTruthy();
  return document.body.innerHTML;
}

maybe("app tile labels in a real browser", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: chrome as string });
  }, 30_000);
  afterAll(async () => {
    await browser?.close();
  });

  it.each(["light", "dark"] as const)(
    "fit inside square tiles at every panel width in %s",
    async (theme) => {
      const html = await gridMarkup();
      const css = await uiStylesheet(html, ["sidebar/sidebar.css"]);
      const page = await browser.newPage({ viewport: { width: 600, height: 900 } });
      try {
        await page.setContent(
          `<!doctype html><html data-theme="${theme}"><head><style>${css}</style></head>` +
            `<body class="bg-frame"><div id="panel" style="display:flex;flex-direction:column;height:900px">${html}</div></body></html>`,
        );
        const widths = new Set<number>();
        for (let panel = 200; panel <= 480; panel += 2) {
          const tiles = await page.evaluate((width) => {
            (document.getElementById("panel") as HTMLElement).style.width = `${width}px`;
            return Array.from(document.querySelectorAll("nav a"), (tile) => {
              const box = tile.getBoundingClientRect();
              const icon = (tile.firstElementChild as HTMLElement).getBoundingClientRect();
              const text = tile.querySelector("[class*='line-clamp']") as HTMLElement;
              const label = text.getBoundingClientRect();
              const border = Number.parseFloat(getComputedStyle(tile).borderBottomWidth);
              // The clamp's bottom padding only widens its clip for descenders; the lines end above it.
              const slack = Number.parseFloat(getComputedStyle(text).paddingBottom);
              const linesBottom = label.bottom - slack;
              return {
                name: tile.getAttribute("title") ?? "",
                width: box.width,
                height: box.height,
                rowTop: box.top,
                above: icon.top - box.top - border,
                below: box.bottom - border - linesBottom,
                beside: Math.min(label.left - box.left, box.right - label.right) - border,
                iconTop: icon.top,
                lines: Math.round(
                  (label.height - slack) / Number.parseFloat(getComputedStyle(text).lineHeight),
                ),
                cut: text.scrollHeight > text.clientHeight,
              };
            });
          }, panel);
          expect(tiles.length).toBeGreaterThanOrEqual(apps.length);
          const iconTops = new Map<number, number>();
          for (const tile of tiles) {
            const at = `${tile.name} in a ${tile.width}px tile (${panel}px panel)`;
            widths.add(tile.width);
            expect(Math.abs(tile.width - tile.height), `${at} is not square`).toBeLessThanOrEqual(0.5);
            expect(tile.beside, `${at}: label runs into the side`).toBeGreaterThanOrEqual(0);
            const first = iconTops.get(tile.rowTop) ?? tile.iconTop;
            iconTops.set(tile.rowTop, first);
            expect(tile.iconTop, `${at}: icon out of line with its row`).toBeCloseTo(first, 0);
            const wide = tile.width >= TWO_LINE_TILE;
            // The smallest one-line tiles have 3px to spare; a tile with two lines keeps at least 4px.
            const room = wide ? 4 : 3;
            expect(tile.above, `${at}: room above the icon`).toBeGreaterThanOrEqual(room);
            expect(tile.below, `${at}: room below the label`).toBeGreaterThanOrEqual(room);
            if (tile.name === "Notes") expect(tile.lines, at).toBe(1);
            if (tile.name === TWO_LINES) {
              // The widest tiles fit this name on one line, whichever fallback font the machine has.
              if (!wide) expect(tile.lines, at).toBe(1);
              else if (tile.width < 76) expect(tile.lines, at).toBe(2);
            }
            if (tile.name === TOO_LONG) {
              expect(tile.lines, at).toBe(wide ? 2 : 1);
              expect(tile.cut, `${at} should be cut short`).toBe(true);
            }
          }
        }
        // The sweep has to cross the point where the second line appears.
        expect(Math.min(...widths)).toBeLessThan(TWO_LINE_TILE);
        expect([...widths].some((w) => w >= TWO_LINE_TILE && w < TWO_LINE_TILE + 2)).toBe(true);
      } finally {
        await page.close();
      }
    },
    60_000,
  );
});
