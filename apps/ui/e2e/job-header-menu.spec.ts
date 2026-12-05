import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright";

const arg = (key: string) => process.argv[process.argv.indexOf(`--${key}`) + 1];
const shots = arg("shots");
assert(shots && arg("base"), "Pass --shots and --base");
mkdirSync(shots, { recursive: true });
const executablePath = process.argv.includes("--chromium") ? arg("chromium") : undefined;
const browser = await chromium.launch({ executablePath, args: ["--no-sandbox"] });
try {
  for (const theme of ["dark", "light"] as const) {
    for (const width of [1280, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme: theme });
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${arg("base")}/e2e/job-header-menu.html`);
      await page.getByText("The hero is shorter").waitFor();
      await page.getByRole("button", { name: "Job actions" }).click();
      await page.getByRole("menuitem", { name: "Move to space" }).waitFor();
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${shots}/${theme}-${width}-menu.png` });
      await page.getByRole("menuitem", { name: "Copy debug log" }).click();
      await page.getByText("Debug log copied").waitFor();
      const log = await page.evaluate(() => navigator.clipboard.readText());
      assert.match(log, /Job id: job_demo/);
      assert.doesNotMatch(log, /Tighten the hero copy/);
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${shots}/${theme}-${width}-copied.png` });
      assert.deepEqual(errors, []);
      await context.close();
    }
  }
} finally {
  await browser.close();
}
