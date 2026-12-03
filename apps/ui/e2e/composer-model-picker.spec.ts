/** Run against the Vite fixture with --base <url> and optionally --chromium <binary>. */
import assert from "node:assert/strict";
import { chromium } from "playwright";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
const browser = await chromium.launch({ executablePath: arg("chromium") });
try {
  const url = `${arg("base")}/e2e/new-job-harness.html`;
  const portrait = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  await portrait.goto(url);
  await portrait.getByRole("button", { name: "More composer options" }).tap();
  const options = portrait.getByRole("dialog", { name: "Composer options" });
  const open = async () => options.getByRole("button", { name: /^Model:/ }).tap();
  const picker = portrait.getByRole("dialog", { name: "Model", exact: true });

  await open();
  await picker.getByRole("radio", { name: /Garden model 20/ }).tap();
  await picker.waitFor({ state: "hidden" });
  await options.getByRole("button", { name: "Model: Garden model 20" }).waitFor();
  await portrait.waitForFunction(() => !history.state?.modelPicker);

  await open();
  await picker.waitFor();
  await portrait.touchscreen.tap(8, 4);
  await picker.waitFor({ state: "hidden" });
  await portrait.waitForFunction(() => !history.state?.modelPicker);
  await open();
  await portrait.goBack();
  await picker.waitFor({ state: "hidden" });
  assert.equal(portrait.url(), url);
  await options.waitFor();

  await open();
  const header = await picker.getByText("Model", { exact: true }).boundingBox();
  assert(header);
  const cdp = await portrait.context().newCDPSession(portrait);
  const x = Math.round(header.x + header.width / 2);
  const y = Math.round(header.y + header.height / 2);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + 70 }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await picker.waitFor({ state: "hidden" });
  await options.waitFor();

  const landscape = await browser.newPage({
    viewport: { width: 844, height: 390 },
    isMobile: true,
    hasTouch: true,
  });
  await landscape.addInitScript(() => {
    // Headless Chromium has no OS keyboard. Expose the resize and pan it would cause.
    const viewport = Object.assign(new EventTarget(), {
      width: 844,
      height: 390,
      offsetTop: 0,
      offsetLeft: 0,
    });
    Object.defineProperty(window, "visualViewport", { value: viewport });
    document.addEventListener("focusin", () => {
      if (document.activeElement instanceof HTMLTextAreaElement) {
        Object.assign(viewport, { height: 160, offsetTop: 24 });
        viewport.dispatchEvent(new Event("resize"));
        viewport.dispatchEvent(new Event("scroll"));
      }
    });
  });
  await landscape.goto(url);
  await landscape.getByRole("radio", { name: /Codex/ }).tap();
  await landscape.getByRole("textbox", { name: "Message Codex" }).fill("Keep this draft");
  await landscape.getByRole("button", { description: "Codex: Default" }).tap();
  const landscapePicker = landscape.getByRole("dialog", { name: "Model", exact: true });
  const box = await landscapePicker.boundingBox();
  assert(box && box.y >= 24 && box.y + box.height <= 184, "sheet fits above the keyboard after viewport pan");
  await landscapePicker.getByRole("radio", { name: "Garden Pro" }).tap();
  await landscapePicker.waitFor({ state: "hidden" });
  await landscape.getByRole("button", { description: "Codex: Garden Pro" }).waitFor();
  assert.equal(
    await landscape.getByRole("textbox", { name: "Message Codex" }).inputValue(),
    "Keep this draft",
  );

  const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await desktop.goto(url);
  await desktop.getByRole("radio", { name: /Codex/ }).click();
  await desktop.getByRole("button", { description: "Codex: Default" }).click();
  const popover = desktop.getByRole("dialog", { name: "Model", exact: true });
  await popover.getByRole("radio", { name: "Garden Pro" }).click();
  await popover.waitFor();
  assert.equal(await desktop.getByRole("button", { name: "Close model picker" }).count(), 0);
  console.log("Portrait, landscape with simulated keyboard, and desktop model picker checks passed.");
} finally {
  await browser.close();
}
