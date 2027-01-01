/** Start Vite in apps/ui, then run this with --base <url> (and --shots <folder>, --chromium <binary>). */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium, type Page } from "playwright";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
const base = arg("base");
assert(base, "Pass --base with the UI's Vite address");
const shots = arg("shots");
if (shots) mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({ executablePath: arg("chromium") });

const display = (page: Page) => page.getByAltText("Live desktop");
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const opacity = (page: Page, value: "0" | "1") =>
  page.waitForFunction(
    (expected) =>
      getComputedStyle(document.querySelector("header:has(fieldset)") as Element).opacity === expected,
    value,
    { timeout: 8000 },
  );
const geometry = (page: Page) => display(page).evaluate((el) => el.getBoundingClientRect().toJSON());
const inputs = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { desktopInputs: { action: string; key?: string }[] }).desktopInputs,
  );
/** Whether the element under this point belongs to the Desktop bar, the display or something else. */
const under = (page: Page, x: number, y: number) =>
  page.evaluate(
    ([px, py]) => {
      const el = document.elementFromPoint(px as number, py as number);
      if (el?.closest("header:has(fieldset)")) return "bar";
      return el?.getAttribute("alt") === "Live desktop" ? "display" : (el?.tagName ?? "nothing");
    },
    [x, y],
  );
const shot = async (page: Page, name: string) => {
  if (shots) await page.screenshot({ path: `${shots}/${name}.png` });
};

/** The display fills as much of the viewport as its 8:5 picture can. */
async function fills(page: Page) {
  const size = page.viewportSize();
  assert(size);
  const rect = await geometry(page);
  const width = Math.min(size.width, (size.height * 8) / 5);
  assert(Math.abs(rect.width - width) <= 1, `width ${rect.width}, expected ${width}`);
  assert(Math.abs(rect.height - (width * 5) / 8) <= 1, `height ${rect.height}`);
  assert(Math.abs(rect.x - (size.width - width) / 2) <= 1, `x ${rect.x}`);
  assert(Math.abs(rect.y - (size.height - (width * 5) / 8) / 2) <= 1, `y ${rect.y}`);
  return rect;
}

async function open(options: {
  width: number;
  height: number;
  theme: "light" | "dark";
  touch?: boolean;
  /** Without the Fullscreen API, as on iPhone Safari. */
  fallback?: boolean;
}) {
  const context = await browser.newContext({
    viewport: { width: options.width, height: options.height },
    hasTouch: !!options.touch,
    isMobile: !!options.touch,
    colorScheme: options.theme,
  });
  if (options.fallback)
    await context.addInitScript(() => {
      Object.defineProperty(Element.prototype, "requestFullscreen", { value: undefined });
    });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  await page.goto(`${base}/e2e/desktop-fullscreen.html`);
  await page.evaluate((theme) => {
    document.documentElement.dataset.theme = theme;
  }, options.theme);
  await display(page).waitFor();
  await page.evaluate(() => document.fonts.ready);
  return {
    page,
    done: async () => {
      assert.deepEqual(errors, []);
      await context.close();
    },
  };
}

try {
  for (const theme of ["dark", "light"] as const)
    for (const fallback of [false, true]) {
      const name = `desktop-${theme}-${fallback ? "fallback" : "native"}`;
      const { page, done } = await open({ width: 1440, height: 900, theme, fallback });
      const header = page.locator("header:has(fieldset)");
      const normal = await geometry(page);
      const normalBar = await header.boundingBox();
      assert(normalBar && normalBar.y > 0, "the bar sits under the title bar");
      assert(normal.y >= normalBar.y + normalBar.height, "the bar reserves its own space");
      await page.waitForTimeout(3500);
      await opacity(page, "1");
      await shot(page, `${name}-normal`);

      // Entry by mouse: the clicked button keeps focus, which must not hold the bar.
      await button(page, "Full screen").click();
      await button(page, "Exit full screen").waitFor();
      assert.equal(await page.evaluate(() => !!document.fullscreenElement), !fallback);
      const full = await fills(page);
      await opacity(page, "1");
      await shot(page, `${name}-full-shown`);
      await page.mouse.move(700, 450);
      await opacity(page, "0");
      assert.equal(await under(page, 720, 10), "display");
      await shot(page, `${name}-full-hidden`);

      // A flick past the top edge shows nothing.
      await page.mouse.move(720, 0);
      await page.mouse.move(720, 300);
      await page.waitForTimeout(500);
      await opacity(page, "0");

      // Resting there does, without moving the display.
      await page.mouse.move(720, 1);
      await opacity(page, "1");
      assert.deepEqual(await geometry(page), full);
      assert.equal(await under(page, 720, 10), "bar");
      await page.mouse.move(720, 20);
      await page.waitForTimeout(3800);
      await opacity(page, "1");
      await page.mouse.move(720, 400);
      await opacity(page, "0");
      assert.deepEqual(await geometry(page), full);

      // Keyboard: Tab reaches the hidden controls and holds them in view.
      await page.keyboard.press("Shift+Tab");
      await opacity(page, "1");
      await page.waitForTimeout(3800);
      await opacity(page, "1");
      assert(await page.evaluate(() => !!document.activeElement?.closest("header:has(fieldset)")));
      await shot(page, `${name}-full-keyboard`);

      // Control: a press goes to the desktop and puts the bar away; keys and the top edge still reach it.
      await display(page).click({ position: { x: 700, y: 450 } });
      await opacity(page, "0");
      await page.waitForFunction(() => document.activeElement?.getAttribute("alt") === "Live desktop");
      await page.keyboard.press("a");
      await page.mouse.move(600, 2);
      await opacity(page, "1");
      const sent = await inputs(page);
      for (const action of ["take", "down", "up", "text", "move"])
        assert(
          sent.some((i) => i.action === action),
          `missing ${action}`,
        );
      // Escape belongs to the browser in native full screen; without that API it goes to the desktop.
      if (fallback) {
        await page.keyboard.press("Escape");
        assert((await inputs(page)).some((i) => i.key === "Escape"));
        await button(page, "Exit full screen").click();
      } else await page.evaluate(() => document.exitFullscreen());
      await button(page, "Full screen").waitFor();
      await page.mouse.move(720, 450);
      await page.waitForTimeout(3500);
      await opacity(page, "1");
      assert.deepEqual(await geometry(page), normal);

      // Entry by keyboard keeps the bar while its button has focus. Without control, so focus stays on it.
      await button(page, "Release control").click();
      await button(page, "Take control").waitFor();
      await page.mouse.move(720, 450);
      await button(page, "Full screen").focus();
      await page.keyboard.press("Enter");
      await button(page, "Exit full screen").waitFor();
      await page.waitForTimeout(3800);
      await opacity(page, "1");
      await page.keyboard.press("Enter");
      await button(page, "Full screen").waitFor();
      await done();
    }

  for (const theme of ["dark", "light"] as const)
    for (const [width, height] of [
      [390, 844],
      [844, 390],
    ] as const) {
      const name = `touch-${theme}-${width}x${height}`;
      const { page, done } = await open({ width, height, theme, touch: true, fallback: true });
      const normal = await geometry(page);
      await shot(page, `${name}-normal`);
      await button(page, "Full screen").tap();
      await button(page, "Exit full screen").waitFor();
      const full = await fills(page);
      await opacity(page, "1");
      // The tapped button's tooltip passes before the picture.
      await page.waitForTimeout(600);
      await shot(page, `${name}-full-shown`);
      await opacity(page, "0");
      const handle = button(page, "Show desktop controls");
      const target = await handle.boundingBox();
      assert(target && target.width >= 44 && target.height >= 44, "touch target");
      await shot(page, `${name}-full-hidden`);
      await handle.tap();
      await opacity(page, "1");
      assert.deepEqual(await geometry(page), full);
      for (const label of ["Exit full screen", "Paste", "Take control"]) {
        const box = await button(page, label).boundingBox();
        assert(box && box.height >= 44 && box.x >= 0 && box.x + box.width <= width, label);
      }
      // A tap on the desktop goes through and puts the bar away.
      await display(page).tap();
      await opacity(page, "0");
      assert((await inputs(page)).some((i) => i.action === "down"));
      await handle.tap();
      await button(page, "Exit full screen").tap();
      await button(page, "Full screen").waitFor();
      await opacity(page, "1");
      assert.deepEqual(await geometry(page), normal);
      assert.equal(await handle.count(), 0);
      await done();
    }
  console.log("Desktop full screen: pointer, keyboard, touch, sizing and normal mode passed.");
} finally {
  await browser.close();
}
