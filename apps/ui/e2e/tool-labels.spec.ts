import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright";

const arg = (key: string) =>
  process.argv.includes(`--${key}`) ? process.argv[process.argv.indexOf(`--${key}`) + 1] : undefined;
const base = arg("base") ?? "http://127.0.0.1:7418";
const shots = arg("shots") ?? new URL("../../../docs/tickets/184/", import.meta.url).pathname;
mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
try {
  for (const phone of [false, true]) {
    const page = await browser.newPage({
      viewport: phone ? { width: 390, height: 844 } : { width: 1200, height: 800 },
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${base}/e2e/tool-labels.html`);
    await page
      .getByText("Read readme.md · Updated app Leads tracker · Tested app Leads tracker using TurnPanel", {
        exact: true,
      })
      .waitFor();
    assert.doesNotMatch((await page.locator("body").textContent()) ?? "", /mcp\.turnpanel/);
    assert.equal(await page.getByTitle("/work/readme.md", { exact: true }).count(), 3);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.screenshot({ path: `${shots}/${phone ? "phone" : "desktop"}.png`, fullPage: true });
    await page.getByRole("button", { name: /Read readme.md using TurnPanel/ }).click();
    await page.getByText("TurnPanel · Files read", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
}
