import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
const shots = arg("shots");
assert(shots, "--shots is required");
mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({ executablePath: arg("chromium"), args: ["--no-sandbox"] });
try {
  for (const theme of ["light", "dark"] as const) {
    for (const phone of [false, true]) {
      const page = await browser.newPage({
        viewport: phone ? { width: 390, height: 844 } : { width: 1200, height: 800 },
        colorScheme: theme,
      });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${arg("base")}/e2e/system-notes.html`);
      await page.getByRole("status").first().waitFor();
      assert.equal(await page.getByRole("status").count(), 5);
      assert.equal(await page.getByText("GitHub connection updated (2 updates)").count(), 1);
      assert.equal(await page.locator("details[open]").count(), 0);
      assert.equal(await page.getByText("You", { exact: true }).count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await page.screenshot({ path: `${shots}/${phone ? "phone" : "desktop"}-${theme}.png`, fullPage: true });
      await page.locator("summary").first().click();
      await page.locator("details[open] pre").waitFor({ state: "visible" });
      assert.match((await page.locator("details[open] pre").textContent()) ?? "", /github_status/);
      assert.deepEqual(errors, []);
      await page.close();
    }
  }
} finally {
  await browser.close();
}
