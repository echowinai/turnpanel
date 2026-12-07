/** Ticket #171: direct navigation and browser Back after sign-in, and light/dark review screenshots. */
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
  for (const mobile of [false, true]) {
    for (const theme of ["light", "dark"] as const) {
      const page = await browser.newPage({
        viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 },
        isMobile: mobile,
        hasTouch: mobile,
        colorScheme: theme,
      });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(`${arg("base")}/e2e/new-job-harness.html`);
      await page.getByLabel("Message Pi", { exact: true }).fill("Plan a garden with native flowers");
      const plus = page.getByRole("button", { name: "Add a harness", exact: true });
      const box = await plus.boundingBox();
      assert(box && box.width >= 44 && box.height >= 44);
      const name = `${mobile ? "phone" : "desktop"}-${theme}`;
      await page.getByRole("radio", { name: "Codex", exact: true }).click();
      const reasoning = page.getByRole("radiogroup", { name: "Reasoning" });
      const medium = reasoning.getByRole("radio", { name: "Medium", exact: true });
      const high = reasoning.getByRole("radio", { name: "High", exact: true });
      assert.equal(await medium.getAttribute("aria-checked"), "true");
      if (mobile) await high.tap();
      else {
        await medium.focus();
        await page.keyboard.press("ArrowRight");
        await page.waitForFunction(() => document.activeElement?.textContent === "High");
        await page.keyboard.press("Space");
      }
      await reasoning.getByRole("radio", { name: "High", exact: true, checked: true }).waitFor();
      await high.blur();
      await page.screenshot({ path: `${shots}/${name}-page.png`, fullPage: true, animations: "disabled" });
      await page.getByRole("radio", { name: /Pi/ }).click();
      if (mobile) await plus.tap();
      else {
        await plus.focus();
        await page.keyboard.press("Enter");
      }
      await page.waitForURL("**/settings/tools");
      assert.equal(await page.getByRole("dialog").count(), 0);
      await page.getByRole("list", { name: "Harnesses" }).waitFor();
      await page.screenshot({ path: `${shots}/${name}-harnesses.png`, animations: "disabled" });
      await page.getByRole("button", { name: "Sign in to Claude Code", exact: true }).click();
      await page.getByLabel("Code from the sign-in page").fill("fictional-code");
      await page.getByRole("button", { name: "Finish sign-in", exact: true }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).last().click();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      await page.goBack();
      await page.getByRole("radio", { name: /Claude Code/ }).waitFor();
      assert.equal(await page.getByRole("radio", { name: /Pi/ }).getAttribute("aria-checked"), "true");
      assert.equal(
        await page.getByLabel("Message Pi", { exact: true }).inputValue(),
        "Plan a garden with native flowers",
      );
      await page.getByRole("radio", { name: /Claude Code/ }).click();
      await page.getByLabel("Message Claude Code", { exact: true }).waitFor();
      assert.equal(
        await page.getByLabel("Message Claude Code", { exact: true }).inputValue(),
        "Plan a garden with native flowers",
      );
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        "no horizontal overflow",
      );
      assert.deepEqual(errors, []);
      await page.close();
    }
  }
  console.log(
    "Desktop and phone, light and dark: reasoning selection, harness navigation, sign-in and draft restoration passed.",
  );
} finally {
  await browser.close();
}
