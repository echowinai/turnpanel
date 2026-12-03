#!/usr/bin/env node
/** Render the production frame with fictional content, exercise viewport transitions and save review evidence.
 * Run after pnpm typecheck: node scripts/smoke-foldable-layout.mjs
 * Chromium emulation checks layout, not physical hardware or Safari/PWA installation behavior.
 */
import assert from "node:assert/strict";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(new URL("../apps/ui/package.json", import.meta.url));
const { createServer } = await import(require.resolve("vite"));
const { chromium } = require("playwright");
const root = fileURLToPath(new URL("../apps/ui", import.meta.url));
const entry = fileURLToPath(new URL("./fixtures/foldable-layout.tsx", import.meta.url));
const output = fileURLToPath(new URL("../docs/reviews/ticket-170/", import.meta.url));
const server = await createServer({
  root,
  server: { host: "127.0.0.1", port: 0, open: false },
  plugins: [
    {
      name: "foldable-smoke-page",
      configureServer(vite) {
        vite.middlewares.use(async (req, res, next) => {
          if (req.url !== "/__foldable") return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await vite.transformIndexHtml(
              req.url,
              `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><div id="root"></div><script type="module" src="/@fs/${entry}"></script>`,
            ),
          );
        });
      },
    },
  ],
});
let browser;
try {
  await mkdir(output, { recursive: true });
  await server.listen();
  const address = server.httpServer.address();
  const url = `http://127.0.0.1:${address.port}/__foldable`;
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH,
    args: ["--no-sandbox", "--enable-experimental-web-platform-features"],
  });
  for (const [device, installed, userAgent] of [
    [
      "iphone",
      false,
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
    ],
    [
      "iphone",
      true,
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
    ],
    [
      "ipad",
      false,
      "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
    ],
    [
      "android",
      false,
      "Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 Chrome/142.0.0.0 Mobile Safari/537.36",
    ],
  ]) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      ...(device === "iphone" ? { recordVideo: { dir: output, size: { width: 1180, height: 900 } } } : {}),
      userAgent,
    });
    await context.addInitScript((standalone) => {
      Object.defineProperty(navigator, "standalone", { value: standalone });
    }, installed);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url);
    const draft = page.getByRole("textbox", { name: "Message" });
    await draft.fill("Keep the herbs beside the path.");
    await draft.evaluate((node) => {
      window.savedDraft = node;
    });
    const sheet = page.getByRole("main", { name: "Plan the garden" });
    await sheet.evaluate((node) => {
      node.scrollTop = 270;
      window.savedSheet = node;
    });
    for (const [width, height] of [
      [390, 844],
      [844, 390],
      [1023, 900],
      [1024, 900],
      [1180, 820],
      [1366, 1024],
      [768, 1024],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(400);
      assert.equal(await page.locator(".frame-navigation").isVisible(), width >= 768);
      assert.equal(
        await page.locator("[data-recents]").getAttribute("data-recents"),
        width >= 768 ? "on" : "off",
      );
      if (width >= 768) {
        assert.equal(await page.locator('[aria-label="Space panel"]').first().isVisible(), true);
        const right = page.locator('[aria-label="Recent jobs"]').first();
        assert.equal(await right.isVisible(), true);
        assert.equal(await right.getAttribute("data-collapsed"), "false");
      }
      assert.equal(await draft.inputValue(), "Keep the herbs beside the path.");
      assert.equal(await draft.evaluate((node) => node === window.savedDraft), true);
      assert.equal(
        await sheet.evaluate((node) => node === window.savedSheet && node.scrollTop === 270),
        true,
      );
      assert.ok(await draft.evaluate((node) => parseFloat(getComputedStyle(node).fontSize) >= 16));
      assert.ok(
        await page
          .getByRole("button", { name: "Navigation", exact: true })
          .evaluate((node) => node.getBoundingClientRect().height >= 44),
      );
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      if (device === "iphone" && !installed && [390, 1024].includes(width))
        await page.screenshot({ path: `${output}${width === 390 ? "outer" : "inner"}.png` });
    }
    // Hamburger pushes the main view at inner widths; touch opens the matching column.
    await page.setViewportSize({ width: 820, height: 900 });
    await page.waitForTimeout(400);
    const leftBefore = await sheet.evaluate((node) => node.getBoundingClientRect().left);
    await page.getByRole("button", { name: "Navigation", exact: true }).click();
    await page.waitForTimeout(500);
    const leftAfter = await sheet.evaluate((node) => node.getBoundingClientRect().left);
    assert.ok(leftAfter < leftBefore, "Hamburger must give content the collapsed column's width");
    const touch = await context.newCDPSession(page);
    const swipe = async (from, to) => {
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: from, y: 280 }],
      });
      for (let step = 1; step <= 10; step++) {
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x: from + ((to - from) * step) / 10, y: 280 }],
        });
        await page.waitForTimeout(25);
      }
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.waitForTimeout(600);
    };
    await swipe(installed ? 2 : 24, 240);
    assert.equal(await page.locator(".responsive-frame").getAttribute("data-panel"), "on");
    const leftHandle = page.getByRole("separator", { name: "Resize left sidebar" });
    const leftBox = await leftHandle.boundingBox();
    assert.ok(leftBox);
    await swipe(leftBox.x + leftBox.width / 2, leftBox.x - 70);
    assert.equal(await page.locator(".responsive-frame").getAttribute("data-panel"), "on");
    assert.ok(Number(await leftHandle.getAttribute("aria-valuenow")) < 240);
    const rightHandle = page.getByRole("separator", { name: "Resize right sidebar" });
    const rightBox = await rightHandle.boundingBox();
    assert.ok(rightBox);
    await swipe(rightBox.x + rightBox.width / 2, rightBox.x + 70);
    assert.ok(Number(await rightHandle.getAttribute("aria-valuenow")) < 256);
    // A live-browser-like canvas owns touch input; the shell must not claim its drags.
    await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.dataset.touchOwner = "";
      Object.assign(canvas.style, {
        position: "fixed",
        left: "80px",
        top: "200px",
        width: "720px",
        height: "200px",
        zIndex: "90",
        touchAction: "none",
      });
      window.pointerSamples = 0;
      canvas.addEventListener("pointermove", () => {
        window.pointerSamples++;
      });
      document.body.append(canvas);
    });
    await swipe(220, 120);
    await swipe(680, 780);
    assert.equal(await page.locator(".responsive-frame").getAttribute("data-panel"), "on");
    assert.equal(
      await page.locator('[aria-label="Recent jobs"]').first().getAttribute("data-collapsed"),
      "false",
    );
    assert.ok(await page.evaluate(() => window.pointerSamples > 0));
    await page.locator("[data-touch-owner]").evaluate((node) => node.remove());

    await page.getByRole("button", { name: "Recent jobs", exact: true }).click();
    await page.waitForTimeout(500);
    await swipe(796, 590);
    assert.equal(
      await page.locator('[aria-label="Recent jobs"]').first().getAttribute("data-collapsed"),
      "false",
    );
    assert.equal(await page.locator(".frame-left-drawer").count(), 0);
    await draft.fill("Still editable after unfolding.");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    await page.getByRole("button", { name: "Navigation", exact: true }).click();
    await page.waitForTimeout(500);
    await page.setViewportSize({ width: 820, height: 900 });
    await page.waitForTimeout(400);
    await draft.fill("Drawer scrim does not block the inner screen.");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    assert.equal(await page.locator("[data-mobile-drawer-collapse]").isVisible(), true);
    assert.deepEqual(errors, []);
    await context.close();
    if (device === "iphone") {
      await page.video().saveAs(`${output}${installed ? "installed" : "browser"}.webm`);
      await unlink(await page.video().path());
    }
  }
  // CDP exposes real CSS segment media queries and env() geometry, not mocked styles.
  const foldContext = await browser.newContext({
    isMobile: true,
    hasTouch: true,
    viewport: { width: 1104, height: 900 },
  });
  const foldPage = await foldContext.newPage();
  await foldPage.goto(url);
  const cdp = await foldContext.newCDPSession(foldPage);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1104,
    height: 900,
    screenWidth: 1104,
    screenHeight: 900,
    deviceScaleFactor: 1,
    mobile: true,
    displayFeature: { orientation: "vertical", offset: 540, maskLength: 24 },
  });
  await foldPage.waitForTimeout(400);
  assert.equal(await foldPage.evaluate(() => matchMedia("(horizontal-viewport-segments: 2)").matches), true);
  const geometry = await foldPage.evaluate(() => {
    const nav = document.querySelector(".frame-navigation").getBoundingClientRect();
    const main = document.querySelector("main").getBoundingClientRect();
    const bar = document.querySelector(".title-bar").getBoundingClientRect();
    return { navRight: nav.right, mainLeft: main.left, barRight: bar.right };
  });
  assert.ok(geometry.navRight <= 540);
  assert.ok(geometry.mainLeft >= 564);
  assert.ok(geometry.barRight <= 540);
  const capture = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  await writeFile(`${output}hinge.png`, Buffer.from(capture.data, "base64"));
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1104,
    height: 900,
    screenWidth: 1104,
    screenHeight: 900,
    deviceScaleFactor: 1,
    mobile: true,
    displayFeature: { orientation: "horizontal", offset: 438, maskLength: 24 },
  });
  await foldPage.waitForTimeout(400);
  assert.ok(
    await foldPage.locator(".signed-in-shell").evaluate((node) => node.getBoundingClientRect().bottom <= 438),
  );
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1104,
    height: 900,
    screenWidth: 1104,
    screenHeight: 900,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 700,
    height: 900,
    screenWidth: 700,
    screenHeight: 900,
    deviceScaleFactor: 1,
    mobile: true,
    displayFeature: { orientation: "vertical", offset: 340, maskLength: 20 },
  });
  await foldPage.waitForTimeout(200);
  assert.ok(
    await foldPage.locator(".signed-in-shell").evaluate((node) => node.getBoundingClientRect().right <= 340),
  );
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1104,
    height: 900,
    screenWidth: 1104,
    screenHeight: 900,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await cdp.send("Emulation.setSafeAreaInsetsOverride", {
    insets: { left: 28, right: 20, top: 0, bottom: 0 },
  });
  await foldPage.waitForTimeout(200);
  assert.equal(
    await foldPage.locator(".responsive-frame").evaluate((node) => getComputedStyle(node).paddingLeft),
    "28px",
  );
  assert.equal(
    await foldPage.locator(".responsive-frame").evaluate((node) => getComputedStyle(node).paddingRight),
    "20px",
  );
  await foldContext.close();
  // Mouse-driven desktop windows use exactly the same thresholds.
  const page = await browser.newPage();
  await page.goto(url);
  for (const width of [390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(300);
    assert.equal(await page.locator(".frame-navigation").isVisible(), width >= 768);
    assert.equal(
      await page.locator("[data-recents]").getAttribute("data-recents"),
      width >= 768 ? "on" : "off",
    );
  }
  console.log(
    "PASS: touch/iPhone UA and standalone flag, outer/inner/rotated/tablet/desktop widths; draft, scroll, drawer, targets and field size preserved.",
  );
} finally {
  await browser?.close();
  await server.close();
}
