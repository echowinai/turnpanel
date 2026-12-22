import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright";

const arg = (key: string) => {
  const index = process.argv.indexOf(`--${key}`);
  return index < 0 ? undefined : process.argv[index + 1];
};
const base = arg("base");
const shots = arg("shots");
assert(base, "Pass --base with the Vite address");
if (shots) mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({ executablePath: arg("chromium"), args: ["--no-sandbox"] });
try {
  for (const host of ["chat", "canvas"]) {
    for (const theme of ["dark", "light"]) {
      for (const width of [390, 775, 1280]) {
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        await page.goto(`${base}/e2e/surface-wrapping.html?host=${host}&theme=${theme}`);
        const table = page.getByRole("table");
        await table.waitFor();
        await page.evaluate(() => document.fonts.ready);
        if (shots) await page.screenshot({ path: `${shots}/${host}-${theme}-${width}.png`, fullPage: true });
        if (!process.argv.includes("--capture-only")) {
          const region = page.getByRole("region", { name: "Table data" });
          assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
          assert(
            await table
              .getByRole("columnheader")
              .first()
              .evaluate((el) => el.clientWidth < 260),
          );
          if (width === 1280) {
            assert(await region.evaluate((el) => el.scrollWidth === el.clientWidth));
          }
          if (width === 390) {
            assert(await region.evaluate((el) => el.scrollWidth > el.clientWidth));
            await region.focus();
            await page.keyboard.press("ArrowRight");
            await page.waitForFunction(() => (document.activeElement?.scrollLeft ?? 0) > 0);
          }
          for (const text of ["Verdict", "2026-12-22 14:35", "2026-12-22 20:41:09", "scheduled", "REVISE"]) {
            const lines = await table.getByText(text, { exact: true }).evaluate((el) => {
              const range = document.createRange();
              range.selectNodeContents(el);
              return new Set(Array.from(range.getClientRects(), (r) => r.top)).size;
            });
            assert.equal(lines, 1, `${host}, ${theme}, ${width}px: ${text}`);
          }
          await table.getByRole("columnheader", { name: "Publish (MT)" }).click();
          await table.getByRole("columnheader", { name: "Publish (MT)" }).click();
          assert.match((await table.getByRole("row").nth(1).textContent()) ?? "", /2026-12-23/);
          await page.getByRole("button", { name: "Checklist", exact: true }).click();
          await page.getByRole("checkbox").check();
          await page.getByText("1/1 complete (100%)").waitFor();
          await page.getByRole("button", { name: "pending", exact: true }).click();
          assert.equal(await table.getByRole("row").count(), 2);
          await page.getByRole("searchbox").fill("draft-fern");
          assert.equal(await table.getByRole("row").count(), 1);
          await page.getByRole("button", { name: "All", exact: true }).click();
          assert.equal(await table.getByRole("row").count(), 2);
          const download = page.waitForEvent("download");
          await page.getByRole("button", { name: "Export CSV" }).click();
          assert.equal((await download).suggestedFilename(), "table-export.csv");
        }
        await page.close();
      }
    }
  }
} finally {
  await browser.close();
}
