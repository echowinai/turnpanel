/** Start Vite in apps/ui, then run this with --base <url> --shots <folder> --chromium <binary>. */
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${arg("base")}/e2e/title-bar.html`);
  await page.getByRole("button", { name: "Ocean", exact: true }).waitFor();
  await page.getByRole("button", { name: "Close", exact: true }).first().waitFor();
  for (const theme of ["light", "dark"]) {
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    await page.screenshot({ path: `${shots}/${theme}-gallery.png`, fullPage: true });
    for (const colour of ["default", "ocean"])
      await page
        .locator(`[data-spacing-example="${colour}"]`)
        .screenshot({ path: `${shots}/spacing-${colour}-${theme}.png` });
    for (const section of await page.locator("[data-preset]").all()) {
      const name = await section.getAttribute("data-preset");
      assert.equal(
        await section.locator("header").evaluate((el) => getComputedStyle(el).marginBottom),
        "0px",
      );
      const strip = section.locator("[data-title-bar-strip]");
      if (name === "default") {
        assert.equal(await strip.count(), 0);
      } else {
        assert.equal(await strip.count(), 1);
        assert.equal(await strip.evaluate((el) => getComputedStyle(el).height), "10px");
        assert.equal(await strip.evaluate((el) => getComputedStyle(el).backgroundImage), "none");
      }
      await section.screenshot({ path: `${shots}/${name}-${theme}.png` });
      assert.equal(await section.getByText("Needs you", { exact: true }).count(), 1);
      assert.equal(await section.getByRole("link", { name: "Update available" }).count(), 1);
    }
  }
  assert.deepEqual(errors, []);
  console.log("Saved preset screenshots and two galleries, without page errors.");
} finally {
  await browser.close();
}
