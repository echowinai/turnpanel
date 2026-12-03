#!/usr/bin/env node
/** Exercise the production account-to-address journey with fictional service responses at phone and desktop widths. */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(new URL("../apps/ui/package.json", import.meta.url));
const { createServer } = await import(require.resolve("vite"));
const { chromium } = require("playwright");
const root = fileURLToPath(new URL("../apps/ui", import.meta.url));
const entry = fileURLToPath(new URL("./fixtures/remote-access-journey.tsx", import.meta.url));
const output = fileURLToPath(new URL("../docs/screenshots/remote-access", import.meta.url));
const fonts = ["instrument-sans/400", "instrument-sans/500", "bricolage-grotesque/600", "ibm-plex-mono/400"]
  .map((font) => `<link rel="stylesheet" href="/node_modules/@fontsource/${font}.css">`)
  .join("");
const server = await createServer({
  root,
  server: { host: "127.0.0.1", port: 0, open: false },
  plugins: [
    {
      name: "remote-access-review",
      configureServer(vite) {
        vite.middlewares.use(async (req, res, next) => {
          if (req.url?.split("?")[0] !== "/__journey") return next();
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(
            await vite.transformIndexHtml(
              req.url,
              `<!doctype html><html data-theme="light"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${fonts}<div id="root"></div><script type="module" src="/@fs/${entry}"></script></html>`,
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
  const base = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const capture = async (name) => {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: `${output}/${name}-${width}.png`, fullPage: true });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    };
    await page.goto(`${base}/__journey?view=account`);
    await page.getByRole("link", { name: "Add remote access · $8/month" }).waitFor();
    await capture("account");
    await page.evaluate(() => {
      window.finishPreviewCheckout();
      window.dispatchEvent(new Event("focus"));
    });
    await page.getByRole("link", { name: "Set up remote access" }).waitFor();
    await page.goto(`${base}/__journey?paid=1`);
    const use = page.getByRole("button", { name: "Use this address" });
    await use.waitFor({ state: "visible" });
    await capture("choose-address");
    await use.click();
    await page.getByRole("link", { name: "Open", exact: true }).waitFor();
    const address = page.getByText("garden-studio.tunnel.example.org", { exact: true });
    assert.equal(
      await address.evaluate((el) => el.scrollWidth <= el.clientWidth),
      true,
      "The whole address must be readable",
    );
    await capture("connected");
    await page.goto(`${base}/__journey?paid=1&full=1`);
    await page.getByText("Your included computers are all in use.").waitFor();
    assert.equal(await page.getByRole("button", { name: "Use this address" }).isEnabled(), false);
    await page.evaluate(() => {
      window.finishPreviewCheckout();
      window.dispatchEvent(new Event("focus"));
    });
    await page.getByRole("button", { name: "Use this address" }).waitFor({ state: "visible" });
    await page.waitForFunction(() =>
      [...document.querySelectorAll("button")].some(
        (button) => button.textContent === "Use this address" && !button.disabled,
      ),
    );
    await capture("extra-computer");
    assert.deepEqual(errors, []);
    await page.close();
    console.log(`Remote-access journey passed at ${width}px`);
  }
} finally {
  await browser?.close();
  await server.close();
}
