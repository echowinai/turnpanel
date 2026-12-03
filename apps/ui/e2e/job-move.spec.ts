import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright";

const arg = (key: string) => process.argv[process.argv.indexOf(`--${key}`) + 1];
const shots = arg("shots");
assert(shots && arg("base"), "Pass --shots and --base");
mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
try {
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${arg("base")}/e2e/job-move.html`);
    await page.getByRole("button", { name: "Job actions" }).click();
    const move = page.getByRole("menuitem", { name: "Move to space…" });
    await move.waitFor();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${shots}/${width}-menu.png` });
    await move.click();
    await page.getByRole("dialog", { name: "Move to space…" }).waitFor();
    await page.getByRole("combobox").selectOption("spc_beta");
    await page.getByText("Also copy these folders").waitFor();
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${shots}/${width}-dialog.png` });
    assert.deepEqual(errors, []);
    assert(await page.getByRole("button", { name: "Move job" }).isEnabled());
    await page.close();
  }
} finally {
  await browser.close();
}
