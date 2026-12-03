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
try {
  for (const scheme of ["light", "dark"] as const) {
    for (const width of [1280, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: scheme });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${arg("base")}/e2e/inbox.html`);
      await page.getByRole("region", { name: "Notifications" }).waitFor();
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${shots}/${scheme}-${width}.png`, fullPage: true });
      assert.deepEqual(errors, []);
      await page.close();
    }
  }
} finally {
  await browser.close();
}
