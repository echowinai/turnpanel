import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright";

const arg = (key: string) =>
  process.argv.includes(`--${key}`) ? process.argv[process.argv.indexOf(`--${key}`) + 1] : undefined;
const shots = arg("shots");
assert(shots && arg("base"), "Pass --shots and --base");
mkdirSync(shots, { recursive: true });
const executablePath = arg("chromium");
const browser = await chromium.launch(executablePath ? { executablePath } : {});
// pane width -> expected columns, in a window that is always 1500px wide
const expected: Record<number, number> = { 320: 1, 480: 1, 640: 2, 960: 3, 1280: 3 };
try {
  const page = await browser.newPage({ viewport: { width: 1500, height: 900 }, colorScheme: "dark" });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${arg("base")}/e2e/surface-compare.html`);
  await page.getByText("Compare options side by side").first().waitFor();
  await page.waitForTimeout(400);
  for (const [width, columns] of Object.entries(expected)) {
    const pane = page.locator(`[data-pane="${width}"]`);
    const result = await pane.evaluate((el) => {
      const cards = [...el.querySelectorAll<HTMLElement>("dl")].map((dl) => dl.parentElement as HTMLElement);
      const tops = new Set(cards.map((c) => Math.round(c.getBoundingClientRect().top)));
      // A label broken mid-word shows as a <dt> taller than 2 lines of text.
      const brokenLabels = [...el.querySelectorAll<HTMLElement>("dt")].filter((dt) => {
        const range = document.createRange();
        range.selectNodeContents(dt);
        const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top)));
        return lines.size > 1 && !/\s/.test(dt.textContent ?? "");
      }).length;
      return {
        columns:
          tops.size === cards.length
            ? 1
            : cards.filter((c) => c.getBoundingClientRect().top === cards[0].getBoundingClientRect().top)
                .length,
        overflow: el.scrollWidth > el.clientWidth + 1,
        brokenLabels,
      };
    });
    assert.equal(result.columns, columns, `${width}px pane should show ${columns} column(s)`);
    assert.equal(result.overflow, false, `${width}px pane overflows sideways`);
    assert.equal(result.brokenLabels, 0, `${width}px pane breaks a label mid-word`);
    await pane.screenshot({ path: `${shots}/compare-${width}.png` });
  }
  assert.deepEqual(errors, []);
  await page.close();
} finally {
  await browser.close();
}
console.log("surface-compare ok");
