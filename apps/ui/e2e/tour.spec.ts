/** Run with: node apps/ui/e2e/tour.spec.ts --base http://127.0.0.1:47460 --shots /tmp/tour-shots */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright";

const arg = (name: string) => process.argv[process.argv.indexOf(`--${name}`) + 1];
const base = arg("base");
const shots = arg("shots");
mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({
  executablePath: process.argv.includes("--chromium") ? arg("chromium") : undefined,
});
const sizes = [
  [320, 568],
  [375, 667],
  [390, 844],
  [430, 932],
  [540, 720],
  [768, 1024],
  [1024, 768],
  [900, 600],
  [844, 390],
  [1440, 900],
];
try {
  for (const theme of ["light", "dark"] as const)
    for (const [width, height] of sizes.filter(
      ([w]) => !process.argv.includes("--width") || w === Number(arg("width")),
    )) {
      const context = await browser.newContext({
        viewport: { width, height },
        isMobile: width < 768,
        hasTouch: width < 1024,
        colorScheme: theme,
      });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(`${base}/e2e/tour.html`);
      if (width < 768) {
        assert.equal(await page.getByRole("button", { name: "Take the tour" }).count(), 0);
        await page.evaluate(() => window.dispatchEvent(new Event("turnpanel:start-walkthrough")));
        await page.waitForTimeout(1500);
        assert.equal(await page.locator("[data-walkthrough-layer]").count(), 0);
        assert.deepEqual(errors, []);
        console.log(`${theme} ${width}x${height}: mobile tour disabled`);
        await context.close();
        continue;
      }
      await page.getByRole("button", { name: "Take the tour" }).click();
      const ids = ["rail", "composer", "model", "recents"];
      for (const id of ids) {
        await page.locator(`[data-walkthrough-target="${id}"]`).waitFor({ timeout: 10000 });
        const dialog = page.getByRole("dialog");
        await dialog.waitFor();
        // Wait for the card's own entrance, separately from the drawer settling.
        await page.waitForTimeout(350);
        const geometry = await page.evaluate(() => {
          const element = document.querySelector('[role="dialog"]');
          if (!element) throw new Error("Missing tour card");
          const card = element.getBoundingClientRect();
          const bands = [...document.querySelectorAll("[data-walkthrough-band]")].map((e) =>
            e.getBoundingClientRect(),
          );
          const top = bands[0].bottom,
            bottom = bands[1].top,
            left = bands[2].right,
            right = bands[3].left;
          const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
          return {
            card: { left: card.left, right: card.right, top: card.top, bottom: card.bottom },
            target: { top, bottom, left, right },
            hit: Boolean(hit && !hit.closest("[data-walkthrough-target], [data-walkthrough-band]")),
            nav: document.body.dataset.nav,
            stats: document.body.dataset.stats,
          };
        });
        const { card, target } = geometry;
        assert(
          card.left >= 0 && card.top >= 0 && card.right <= width + 1 && card.bottom <= height + 1,
          `${width}x${height} ${id}: card outside screen ${JSON.stringify(geometry)}`,
        );
        if (width < 1024)
          assert(
            card.bottom <= target.top ||
              card.top >= target.bottom ||
              card.right <= target.left ||
              card.left >= target.right,
            `${width}x${height} ${id}: card covers target`,
          );
        assert(geometry.hit, `${id}: target cannot receive taps`);
        assert.equal(geometry.nav, "false", "desktop tour must not open the phone navigation drawer");
        assert.equal(geometry.stats, "false", "desktop tour must not open the phone recent drawer");
        if ([320, 390, 844, 768].includes(width))
          await page.screenshot({ path: `${shots}/${theme}-${width}x${height}-${id}.png` });
        await dialog
          .getByRole("button", { name: id === ids.at(-1) ? "Finish" : "Next", exact: true })
          .click();
      }
      await page.waitForFunction(
        () => document.body.dataset.nav === "false" && document.body.dataset.stats === "false",
      );
      assert.equal(await page.locator("[data-walkthrough-target]").count(), 0);
      // Replay after toggling the docked recent column, then skip.
      await page.getByRole("button", { name: "Recent", exact: true }).click();
      await page.evaluate(() => window.dispatchEvent(new Event("turnpanel:start-walkthrough")));
      await page.getByRole("button", { name: "Skip", exact: true }).click();
      assert.equal(await page.evaluate(() => document.body.dataset.stats), "false");
      // Start again and tap the highlighted space. The event reaches the control and ends the tour.
      await page.evaluate(() => window.dispatchEvent(new Event("turnpanel:start-walkthrough")));
      const first = ids[0];
      await page.locator(`[data-walkthrough-target="${first}"]`).waitFor();
      await page.locator('nav[aria-label="Spaces"] a').first().click();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      assert.deepEqual(errors, []);
      console.log(`${theme} ${width}x${height}: all ${ids.length} steps visible, reachable and restored`);
      await context.close();
    }
} finally {
  await browser.close();
}
