/**
 * The emailed code step on narrow screens (ticket #214). Start Vite in apps/ui, then run
 *
 *   node apps/ui/e2e/email-code.spec.ts --base <vite address> --shots <folder>
 *
 * (and --chromium <binary> if Playwright has no browser installed). At 320, 360, 390 and 1280px in light and dark
 * it checks that all six boxes sit on one row inside the card at the same size, nothing scrolls sideways, the resend
 * row stays close under the boxes, typing moves focus along and a pasted code fills every box.
 */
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
const boxName = /Digit \d of 6/;
try {
  for (const scheme of ["light", "dark"] as const) {
    for (const width of [320, 360, 390, 1280]) {
      const context = await browser.newContext({
        viewport: { width, height: 800 },
        colorScheme: scheme,
        hasTouch: width < 640,
        isMobile: width < 640,
      });
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${arg("base")}/e2e/email-code.html`);
      await page.getByRole("heading", { name: "Check your email" }).waitFor();
      await page.waitForTimeout(600);
      const where = `${scheme} ${width}px`;

      const layout = await page.evaluate(() => {
        const rect = (el: Element | null) => el?.getBoundingClientRect();
        const inputs = [...document.querySelectorAll("fieldset input")].map((el) =>
          el.getBoundingClientRect(),
        );
        const form = rect(document.querySelector("form"));
        const resend = rect(
          [...document.querySelectorAll("span")].find((s) => s.textContent?.startsWith("Didn't")) ?? null,
        );
        return {
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          inputs: inputs.map((r) => ({
            left: r.left,
            right: r.right,
            top: r.top,
            bottom: r.bottom,
            width: r.width,
          })),
          form: form && { left: form.left, right: form.right },
          resendTop: resend?.top ?? 0,
        };
      });
      assert.equal(layout.overflow, false, `${where}: the page scrolls sideways`);
      assert.equal(layout.inputs.length, 6, `${where}: six boxes`);
      const [first] = layout.inputs;
      assert(first && layout.form);
      for (const box of layout.inputs) {
        assert(Math.abs(box.top - first.top) < 1, `${where}: the boxes share one row`);
        assert(Math.abs(box.width - first.width) < 1, `${where}: the boxes are the same width`);
        assert(
          box.left >= layout.form.left - 0.5 && box.right <= layout.form.right + 0.5,
          `${where}: a box leaves the card`,
        );
      }
      assert(first.width >= 32 && first.width <= 64, `${where}: a box is ${first.width}px wide`);
      const gap = layout.resendTop - first.bottom;
      assert(gap < 56, `${where}: the resend row is ${gap}px under the boxes`);

      await page.screenshot({ path: `${shots}/${scheme}-${width}.png`, fullPage: true });

      // Typing moves along; Backspace on an empty box goes back.
      const boxes = page.getByRole("textbox", { name: boxName });
      await boxes.nth(0).focus();
      await page.keyboard.type("483");
      assert.equal(
        await boxes.nth(3).evaluate((el) => el === document.activeElement),
        true,
        `${where}: focus moves on`,
      );
      await page.keyboard.press("Backspace");
      assert.equal(
        await boxes.nth(2).evaluate((el) => el === document.activeElement),
        true,
        `${where}: Backspace goes back`,
      );

      // A pasted code fills every box, from any box.
      await page.evaluate(() => navigator.clipboard.writeText("729 104"));
      await boxes.nth(4).focus();
      await page.keyboard.press("Control+V");
      const values = await boxes.evaluateAll((els) =>
        els.map((el) => (el as HTMLInputElement).value).join(""),
      );
      assert.equal(values, "729104", `${where}: the pasted code fills the boxes`);
      await page.screenshot({ path: `${shots}/${scheme}-${width}-filled.png`, fullPage: true });

      assert.deepEqual(errors, []);
      await context.close();
    }
  }
} finally {
  await browser.close();
}
console.log("email code step: all checks passed");
