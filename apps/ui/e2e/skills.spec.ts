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
  for (const theme of ["light", "dark"] as const) {
    for (const phone of [false, true]) {
      const page = await browser.newPage({
        viewport: phone ? { width: 390, height: 844 } : { width: 1340, height: 1000 },
        colorScheme: theme,
        isMobile: phone,
        hasTouch: phone,
      });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const label = `${phone ? "phone" : "desktop"}-${theme}`;
      await page.goto(`${arg("base")}/e2e/skills.html`);
      await page.getByRole("heading", { name: "Skills", exact: true }).waitFor();
      assert.equal(await page.getByRole("link", { name: "Skills" }).getAttribute("aria-current"), "page");
      await page.getByRole("article", { name: "release-notes" }).waitFor();
      await page.screenshot({ path: `${shots}/${label}-list.png`, fullPage: true });
      await page.getByRole("combobox", { name: "Filter by harness" }).selectOption("Claude Code");
      assert.equal(await page.getByRole("article").count(), 2);
      await page.getByRole("combobox", { name: "Filter by harness" }).selectOption("");
      await page.getByRole("button", { name: "Edit skill release-notes" }).click();
      const editor = page.getByRole("textbox", { name: "Rich Markdown editor" });
      await editor.waitFor();
      assert.equal(await editor.locator("table").count(), 1);
      assert.equal(await editor.locator("pre code").count(), 1);
      assert.equal(await editor.getByRole("link", { name: "release checklist" }).count(), 1);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await page.screenshot({ path: `${shots}/${label}-detail.png`, fullPage: true });
      await editor.press("Control+End");
      await editor.press("ArrowDown");
      await editor.press("Enter");
      await editor.press("Control+b");
      await page.keyboard.insertText("Ready for review.");
      await page.getByRole("button", { name: "Save changes" }).click();
      await page.getByText("Saved", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Markdown source" }).click();
      const source = page.getByRole("textbox", { name: "SKILL.md" });
      const current = await source.inputValue();
      assert.match(current, /Ready for review\./);
      const description = page.getByRole("textbox", { name: "Description" });
      await description.fill("Use when preparing release notes for customers.");
      assert.match(await source.inputValue(), /description: Use when preparing release notes for customers/);
      await source.fill(`${await source.inputValue()}\n\nRead the [template](references/template.md).\n`);
      await page.getByText("Reference not found: references/template.md").waitFor();
      await page.getByRole("button", { name: "Save changes" }).click();
      await page.getByText("Saved", { exact: true }).waitFor();
      if (phone) await page.getByRole("button", { name: "Skill files" }).click();
      await page
        .getByRole("navigation", { name: "Skill files" })
        .getByRole("button", { name: "New file" })
        .click();
      const dialog = page.getByRole("dialog", { name: "New file" });
      await dialog.getByRole("textbox", { name: "Path inside the skill" }).fill("references/template.md");
      await dialog.getByRole("button", { name: "Create" }).click();
      if (phone) await page.getByRole("button", { name: "Skill files" }).click();
      await page
        .getByRole("navigation", { name: "Skill files" })
        .getByRole("button", { name: "SKILL.md" })
        .click();
      await editor.waitFor();
      assert.equal(await page.getByText("Reference not found: references/template.md").count(), 0);
      assert.deepEqual(errors, []);
      await page.close();
    }
  }
} finally {
  await browser.close();
}
