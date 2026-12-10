import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright";

const arg = (name: string) => {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : process.argv[index + 1];
};
const base = arg("base");
assert(base, "Pass --base with the UI's Vite address");
const shots = arg("shots");
if (shots) mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({ executablePath: arg("chromium") });

try {
  for (const theme of ["dark", "light"] as const) {
    for (const mobile of [false, true]) {
      const viewport = mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 };
      const context = await browser.newContext({
        viewport,
        isMobile: mobile,
        hasTouch: mobile,
        colorScheme: theme,
        permissions: ["clipboard-read", "clipboard-write"],
      });
      const page = await context.newPage();
      await page.goto(`${base}/e2e/job-header-menu.html`);
      const field = page.getByRole("textbox", { name: /^Message / });
      await field.waitFor();
      await page.evaluate(() => document.fonts.ready);
      const height = () => field.evaluate((el) => el.clientHeight);
      const restingHeight = await height();

      await field.press("A");
      assert.equal(await height(), restingHeight);
      await field.press("Shift+Enter");
      assert((await height()) > restingHeight, "Typing a line break grows the field");
      await field.press("Backspace");
      assert.equal(await height(), restingHeight, "Removing a line shrinks the field");
      await field.fill("");

      const wrappedDraft = "Could you review the garden notes and suggest what to plant this spring? ".repeat(
        3,
      );
      await field.fill(wrappedDraft);
      assert((await height()) > restingHeight, "A line that wraps grows the field");
      const wideHeight = await height();
      if (!mobile) {
        await page.getByRole("form", { name: "Message" }).evaluate((form) => {
          form.style.maxWidth = "320px";
        });
        await page.waitForFunction(
          (previous) => (document.querySelector("textarea")?.clientHeight ?? 0) > previous,
          wideHeight,
        );
        await page.getByRole("form", { name: "Message" }).evaluate((form) => {
          form.style.maxWidth = "";
        });
      }

      await field.fill("");
      assert.equal(await height(), restingHeight);
      const pastedDraft = "Spring garden plan\nPrepare the beds\nCheck the seeds\nSet a planting date\n";
      await page.evaluate((draft) => navigator.clipboard.writeText(draft), pastedDraft);
      await field.press("ControlOrMeta+v");
      assert.equal(await field.inputValue(), pastedDraft, "The short paste stays in the field");
      assert((await height()) > restingHeight, "Pasting multiline text grows the field");

      if (shots) await page.screenshot({ path: `${shots}/${mobile ? "mobile" : "desktop"}-${theme}.png` });

      const longDraft = "Review the garden plan\n".repeat(30);
      await field.fill(longDraft);
      const cappedHeight = await height();
      assert(cappedHeight > restingHeight && cappedHeight <= viewport.height / 3);
      await field.fill(longDraft.repeat(2));
      assert.equal(await height(), cappedHeight, "More lines after the cap stay inside the field");
      assert(await field.evaluate((el) => el.scrollHeight > el.clientHeight));
      await field.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      assert(await field.evaluate((el) => el.scrollTop > 0), "The long draft scrolls");

      if (mobile) {
        // Headless Chromium has no phone keyboard. Simulate the change to the visual viewport alone.
        await page.evaluate(() => {
          const visual = window.visualViewport;
          if (!visual) throw new Error("Visual viewport unavailable");
          Object.defineProperty(visual, "height", { configurable: true, value: 240 });
          visual.dispatchEvent(new Event("resize"));
        });
        assert((await height()) <= 80, "A smaller visual viewport lowers the height limit");
        await page.evaluate(() => {
          const visual = window.visualViewport;
          if (!visual) return;
          Reflect.deleteProperty(visual, "height");
          visual.dispatchEvent(new Event("resize"));
        });
        assert.equal(await height(), cappedHeight);
      }

      await page.setViewportSize({ width: viewport.width, height: 320 });
      await page.waitForFunction(
        (previous) => (document.querySelector("textarea")?.clientHeight ?? Infinity) < previous,
        cappedHeight,
      );
      const send = page.getByRole("button", { name: "Send", exact: true });
      assert(await send.evaluate((el) => el.getBoundingClientRect().bottom <= window.innerHeight));
      await send.click();
      assert.equal(await field.inputValue(), "");
      assert.equal(await height(), restingHeight, "Sending restores the resting height");
      await context.close();
    }
  }
  console.log("Composer height passed on desktop and mobile in both themes");
} finally {
  await browser.close();
}
