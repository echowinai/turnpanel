/** Start Vite in apps/ui, then run this with --base <url> --shots <folder> --chromium <binary>. */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright";
import { TITLE_BAR_CONTENT } from "../../../packages/tokens/dist/index.js";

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
      assert.equal(
        await section.locator("header").evaluate((el) => getComputedStyle(el, "::after").content),
        name === "default" ? "none" : '""',
      );
      await section.screenshot({ path: `${shots}/${name}-${theme}.png` });
      assert.equal(await section.getByText("Needs you", { exact: true }).count(), 1);
      assert.equal(await section.getByRole("link", { name: "Update available" }).count(), 1);
      if (name !== "default") {
        const content = TITLE_BAR_CONTENT[theme as "light" | "dark"];
        const failures = await section.locator("header").evaluate((header, c) => {
          const errors: string[] = [];
          const normalized = (color: string) => {
            const el = document.createElement("span");
            el.style.color = color;
            document.body.append(el);
            const result = getComputedStyle(el).color;
            el.remove();
            return result;
          };
          const check = (selector: string, expected: string) => {
            for (const el of header.querySelectorAll(selector))
              if (getComputedStyle(el).color !== normalized(expected))
                errors.push(`${selector}: ${getComputedStyle(el).color}`);
          };
          check(".text-title-ink, .text-accent-deep", c.ink);
          check(".text-ink-muted, .sm\\:text-ink-subtle", c.muted);
          check('[data-title-status="waiting"]', c.warning);
          return errors;
        }, content);
        assert.deepEqual(failures, [], `${name} ${theme}: real element ink matches tested contrast tokens`);
        const search = section.getByRole("button", { name: "Search", exact: true });
        await search.hover();
        const hover = await search.evaluate((el) => ({
          ink: getComputedStyle(el).color,
          bg: getComputedStyle(el).backgroundColor,
        }));
        assert(hover.bg !== "rgba(0, 0, 0, 0)", "Hover keeps a visible control surface");
        await search.focus();
        assert.equal(await search.evaluate((el) => getComputedStyle(el).outlineStyle), "solid");
        await search.evaluate((el) => (el as HTMLElement).blur());
        await page.mouse.move(0, 0);
      }
      if (name !== "default")
        assert.match(
          await section.locator("header").evaluate((el) => getComputedStyle(el).backgroundImage),
          /linear-gradient/,
        );
    }
  }
  assert.deepEqual(errors, []);
  console.log("Saved 26 preset screenshots and two galleries, without page errors.");
} finally {
  await browser.close();
}
