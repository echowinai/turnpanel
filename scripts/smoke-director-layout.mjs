#!/usr/bin/env node
/** Chromium smoke test using the production Director and fictional data. Run after pnpm typecheck. */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(new URL("../apps/ui/package.json", import.meta.url));
const { createServer } = await import(require.resolve("vite"));
const { chromium } = require("playwright");
const root = fileURLToPath(new URL("../apps/ui", import.meta.url));
const entry = fileURLToPath(new URL("../apps/ui/fixtures/director-layout.tsx", import.meta.url));
const evidence = process.env.DIRECTOR_LAYOUT_EVIDENCE;
const chromeArgument = process.argv.indexOf("--chromium");
const chromePath = chromeArgument < 0 ? process.env.CHROMIUM_PATH : process.argv[chromeArgument + 1];
const captureBaseline = process.argv.includes("--baseline");
const server = await createServer({
  root,
  server: { host: "127.0.0.1", port: 0 },
  plugins: [
    {
      name: "director-layout-smoke",
      configureServer(vite) {
        vite.middlewares.use(async (req, res, next) => {
          if (!req.url.startsWith("/__director?")) return next();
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
  if (evidence) await mkdir(evidence, { recursive: true });
  await server.listen();
  const { port } = server.httpServer.address();
  browser = await chromium.launch({ executablePath: chromePath, headless: true });
  for (const theme of ["dark", "light"]) {
    for (const touch of [true, false]) {
      const widths = touch ? [390, 320, 340, 375, 430, 768, 896, 390] : [1440, 1024, 320, 1440];
      const height = touch ? 844 : 900;
      const page = await browser.newPage({
        hasTouch: touch,
        isMobile: touch,
        viewport: { width: widths[0], height },
      });
      page.setDefaultTimeout(8000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${port}/__director?theme=${theme}`);
      const composer = page.getByPlaceholder(
        captureBaseline ? "What would you like to do?" : "Message Director…",
      );
      await composer.waitFor({ timeout: 8000 }).catch(async (error) => {
        console.log(await page.locator("body").textContent());
        throw error;
      });
      const toolbar = page.getByRole("main", { name: "Director" }).locator("header").first();
      const model = toolbar.getByRole("button", { name: /^Director model:/ });
      const activate = (target) => (touch ? target.tap() : target.press("Enter"));
      const channel = page.locator("[data-transcript-scroller]");
      await model.getByText(/Extended Context/).waitFor({ state: "attached" });
      await page.evaluate(() => document.fonts.ready);
      const captured = new Set();
      for (const width of widths) {
        await page.setViewportSize({ width, height });
        await page.evaluate(
          () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        );
        if (evidence && !captured.has(width) && (touch || width === 1440)) {
          captured.add(width);
          await page.locator("[data-transcript-scroller]").evaluate((node) => {
            node.scrollTop = 0;
          });
          await composer.blur();
          await page.screenshot({
            path: join(evidence, `${captureBaseline ? "before" : "after"}-${theme}-${width}.png`),
          });
        }
        const problems = await toolbar.evaluate(
          (header, minimum) => {
            const bounds = header.getBoundingClientRect();
            const controls = Array.from(header.querySelectorAll("button"));
            const problems = [];
            for (const [i, button] of controls.entries()) {
              const rect = button.getBoundingClientRect();
              const label = button.getAttribute("aria-label");
              if (
                rect.x < bounds.x ||
                rect.right > bounds.right ||
                rect.width < minimum ||
                rect.height < minimum
              ) {
                problems.push(`${label} is clipped or too small (${rect.width} × ${rect.height})`);
              }
              for (const icon of button.querySelectorAll("svg")) {
                const inner = icon.getBoundingClientRect();
                if (inner.width && (inner.left < rect.left || inner.right > rect.right)) {
                  problems.push(`${label} icon extends outside its button`);
                }
              }
              for (const other of controls.slice(i + 1)) {
                const next = other.getBoundingClientRect();
                if (
                  rect.left < next.right &&
                  rect.right > next.left &&
                  rect.top < next.bottom &&
                  rect.bottom > next.top
                ) {
                  problems.push(`${label} overlaps ${other.getAttribute("aria-label")}`);
                }
              }
            }
            return problems;
          },
          touch ? 44 : 24,
        );
        console.log(
          `${theme} ${width}px ${touch ? "touch" : "pointer"}: ${problems.join("; ") || "toolbar fits"}`,
        );
        if (captureBaseline) continue;
        assert.deepEqual(problems, []);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.equal(await channel.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
        assert.equal(await model.evaluate((node) => node.getBoundingClientRect().width >= 110), true);
        const jobs = page.getByRole("region", { name: "Jobs Director is working on" });
        const live = jobs.getByRole("link", { name: /orchard irrigation plan, Garden Studio, Running$/ });
        const liveBox = await live.boundingBox();
        const channelBox = await channel.boundingBox();
        assert.ok(liveBox.height >= (touch ? 44 : 36));
        assert.ok(liveBox.x >= channelBox.x && liveBox.x + liveBox.width <= channelBox.x + channelBox.width);
        // Above the transcript, never over it.
        assert.ok(liveBox.y + liveBox.height <= channelBox.y);
        for (const text of ["Review the orchard irrigation plan", "Garden Studio", "Running"])
          assert.ok((await live.getByText(text, { exact: true }).boundingBox()).width >= 40, text);
        const controlHeight = touch ? 44 : 32;
        const harness = toolbar.getByRole("combobox", { name: "Director harness" });
        const harnessBox = await harness.boundingBox();
        const modelBox = await model.boundingBox();
        assert.equal(harnessBox.height, controlHeight);
        assert.equal(modelBox.height, controlHeight);
        assert.equal(harnessBox.y, modelBox.y);
        const { clientHeight, clientWidth } = await toolbar.evaluate(({ clientHeight, clientWidth }) => ({
          clientHeight,
          clientWidth,
        }));
        assert.equal(clientHeight, clientWidth >= 640 ? controlHeight + 8 : controlHeight * 2 + 12);

        const actions = toolbar.getByRole("button", { name: "Director actions" });
        await activate(actions);
        await page.getByRole("menuitem", { name: "Director settings" }).waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("menu").waitFor({ state: "hidden" });

        await activate(harness);
        await page.getByRole("option", { name: "Other harness" }).waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("listbox").waitFor({ state: "hidden" });

        const selectedModel = await model.getAttribute("aria-label");
        const update = selectedModel.includes("Orchard Mini") ? /Extended Context/ : /Orchard Mini/;
        await activate(model);
        const picker = page.getByRole("dialog", { name: "Director model" });
        const choice = picker.getByRole("radio", { name: update });
        if (touch) await choice.tap();
        else await choice.press("Space");
        if (await picker.isVisible()) await page.keyboard.press("Escape");
        await picker.waitFor({ state: "hidden" });
        await toolbar.getByRole("button", { name: update }).waitFor();

        if (width < 880) {
          await activate(toolbar.getByRole("button", { name: "Show work panel" }));
          const panel = page.getByRole("complementary", { name: "Director operations panel" });
          const close = panel.getByRole("button", { name: "Close work panel" });
          const views = panel.getByRole("navigation", { name: "Director views" });
          for (const name of [/^Work/, /^Canvas/, /^Systems/]) {
            const tab = views.getByRole("button", { name });
            assert.ok(await tab.locator("svg").isVisible());
            assert.equal((await tab.boundingBox()).height, touch ? 44 : 28);
          }
          assert.equal((await close.boundingBox()).y, (await views.boundingBox()).y + (touch ? 0 : -2));
          await activate(panel.getByRole("button", { name: "Systems", exact: true }));
          await activate(close);
          await panel.waitFor({ state: "hidden" });
          await activate(toolbar.getByRole("button", { name: "Open Canvas" }));
          await views.getByRole("button", { name: "Canvas", pressed: true }).waitFor();
          await activate(close);
          await panel.waitFor({ state: "hidden" });
        }

        if (width === 320) {
          await activate(toolbar.getByRole("button", { name: "Talk to Director" }));
          const voice = page.getByRole("dialog", { name: "Use your microphone?" });
          await voice.getByRole("button", { name: "Cancel" }).click();
          assert.equal(
            await channel.getByText(/orchard irrigation review|conversation was compacted/).count(),
            0,
          );
          await activate(toolbar.getByRole("button", { name: "Show work panel" }));
          const panel = page.getByRole("complementary", { name: "Director operations panel" });
          await activate(
            panel.getByRole("navigation", { name: "Director views" }).getByRole("button", { name: /^Work/ }),
          );
          await activate(panel.getByRole("button", { name: "Recent activity" }));
          const activity = panel.getByRole("button", { name: /orchard irrigation review/ });
          await activate(activity);
          assert.equal(await activity.getAttribute("aria-expanded"), "true");
          assert.equal(
            await activity.evaluate((node) => {
              const label = node.querySelector("[title]");
              return label.clientHeight >= label.scrollHeight;
            }),
            true,
          );
          await activate(activity);
          await activate(panel.getByRole("button", { name: "Close work panel" }));
          await panel.waitFor({ state: "hidden" });
          const reply = channel.getByRole("button", { name: "Copy response markdown" });
          await reply.scrollIntoViewIfNeeded();
          assert.ok(await reply.evaluate((node) => node.getBoundingClientRect().right <= innerWidth));
          await activate(channel.getByRole("button", { name: "Good response" }));

          const options = page.getByRole("button", { name: "More composer options" });
          await activate(options);
          await page.getByRole("button", { name: "Attach", exact: true }).waitFor();
          await page.keyboard.press("Escape");
          await composer.fill("Keep this fictional draft across resizing.");
          await composer.evaluate((node) => {
            window.savedDirectorComposer = node;
          });
          await page.setViewportSize({ width: 430, height: 600 });
          await page.evaluate(() => {
            document.documentElement.style.setProperty("--safe-left", "8px");
            document.documentElement.style.setProperty("--safe-right", "8px");
            document.documentElement.style.setProperty("--safe-bottom", "20px");
          });
          assert.equal(await composer.evaluate((node) => node === window.savedDirectorComposer), true);
          assert.equal(await composer.inputValue(), "Keep this fictional draft across resizing.");
          assert.ok(
            await composer.evaluate((node) => node.getBoundingClientRect().bottom <= innerHeight - 20),
          );
          await composer.fill("");
          await page.evaluate(() => {
            for (const edge of ["left", "right", "bottom"]) {
              document.documentElement.style.removeProperty(`--safe-${edge}`);
            }
          });
        }
      }
      assert.deepEqual(errors, []);
      await page.close();
    }
  }
  // Jobs arriving above the transcript: a reader at its end stays there, and a request keeps its actions in view.
  for (const height of [844, 600]) {
    const page = await browser.newPage({ hasTouch: true, isMobile: true, viewport: { width: 390, height } });
    page.setDefaultTimeout(8000);
    await page.goto(`http://127.0.0.1:${port}/__director?theme=dark&benchmark`);
    const jobs = page.getByRole("region", { name: "Jobs Director is working on" });
    const channel = page.locator("[data-transcript-scroller]");
    const work = (count) =>
      page.evaluate((n) => {
        const job = (_, i) => ({ jobId: `job_${i}`, title: `Fictional job ${i}` });
        window.benchmark.work(Array.from({ length: n }, job));
      }, count);
    const atEnd = (node) =>
      node.scrollHeight > node.clientHeight + 100 &&
      node.scrollHeight - node.scrollTop - node.clientHeight <= 1;
    const settled = () => page.waitForTimeout(500);
    await jobs.waitFor();
    await work(0);
    await jobs.waitFor({ state: "hidden" });
    await page.evaluate(() =>
      window.benchmark.job("message.assistant", {
        messageId: "long",
        text: "A fictional planting note.\n\n".repeat(60),
      }),
    );
    await settled();
    await channel.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await settled();
    assert.equal(await channel.evaluate(atEnd), true);
    await work(3);
    await jobs.getByRole("link", { name: /Fictional job 2/ }).waitFor();
    await settled();
    assert.equal(await channel.evaluate(atEnd), true, "the transcript left its end when jobs appeared");

    await page.evaluate(() =>
      window.benchmark.job("question.asked", {
        questionId: "beds",
        text: "Which beds should be planted first? ".repeat(60),
        choices: ["North", "South"],
        allowFreeText: true,
      }),
    );
    const answer = page.getByRole("button", { name: "Answer", exact: true });
    await answer.waitFor();
    for (const count of [0, 3, 5]) {
      await work(count);
      if (count) await jobs.waitFor();
      else await jobs.waitFor({ state: "hidden" });
      await settled();
      const chat = await page.locator("[data-job-page]").boundingBox();
      const button = await answer.boundingBox();
      assert.ok(
        button.y + button.height <= chat.y + chat.height,
        `${count} jobs pushed Answer out of view at ${height}px`,
      );
    }
    console.log(`jobs above a transcript and a request at ${height}px: fits`);
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
