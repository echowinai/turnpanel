/**
 * Ticket #161: New space is visible without hover on a desktop and a tap away on a phone. Start Vite in apps/ui,
 * then run this with --base <url> --shots <folder> and --chromium <binary> if Playwright has no browser installed.
 */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium, type Page } from "playwright";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
const shots = arg("shots");
assert(shots, "--shots is required");
mkdirSync(shots, { recursive: true });

const opened = (page: Page) => page.evaluate(() => Number(document.body.dataset.newSpaceFrom ?? 0));
/** The picker's list fades in; wait until it is fully shown. */
const listShown = (page: Page) =>
  page.waitForFunction(() => {
    const list = document.querySelector<HTMLElement>(".space-picker-body");
    return list !== null && getComputedStyle(list).opacity === "1";
  });
const closeDialog = async (page: Page) => {
  await page.keyboard.press("Escape");
  await page.getByRole("dialog", { name: "New space" }).waitFor({ state: "hidden" });
};

const browser = await chromium.launch({ executablePath: arg("chromium"), args: ["--no-sandbox"] });
try {
  // Desktop: both entry points show with the mouse nowhere near them.
  const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors: string[] = [];
  desktop.on("pageerror", (e) => errors.push(e.message));
  await desktop.goto(`${arg("base")}/e2e/new-space.html`);
  const rail = desktop.getByRole("navigation", { name: "Spaces" });
  const plus = rail.getByRole("button", { name: "New space" });
  await plus.waitFor();
  assert.equal(await plus.getAttribute("title"), "New space");
  assert(await plus.isVisible(), "the rail's + shows without hover");
  await desktop.screenshot({ path: `${shots}/desktop-rail.png` });
  await plus.click();
  await desktop.getByRole("dialog", { name: "New space" }).waitFor();
  await desktop.screenshot({ path: `${shots}/desktop-dialog.png` });
  await closeDialog(desktop);
  await desktop.getByRole("button", { name: /Switch space/ }).click();
  const row = desktop.locator("[data-space-picker-new]");
  await row.waitFor();
  await listShown(desktop);
  await desktop.screenshot({ path: `${shots}/desktop-switcher.png` });
  await row.click();
  await desktop.getByRole("dialog", { name: "New space" }).waitFor();
  assert.equal(await opened(desktop), 2);
  assert.deepEqual(errors, []);

  // Phone: touch only, no hover. Both are taps, with targets of at least 44px.
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const phone = await context.newPage();
  await phone.goto(`${arg("base")}/e2e/new-space.html`);
  const phonePlus = phone
    .getByRole("navigation", { name: "Spaces" })
    .getByRole("button", { name: "New space" });
  await phonePlus.waitFor();
  const box = await phonePlus.boundingBox();
  assert(box && box.width >= 44 && box.height >= 44, `the rail's + is ${box?.width}x${box?.height}`);
  await phone.screenshot({ path: `${shots}/phone-drawer.png` });
  await phonePlus.tap();
  const sheet = phone.getByRole("dialog", { name: "New space" });
  await sheet.waitFor();
  // Measured once its pop-in has finished.
  await sheet.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  const sheetBox = await sheet.boundingBox();
  assert(
    sheetBox && Math.round(sheetBox.x) === 0 && Math.round(sheetBox.width) === 390,
    "a full-width sheet",
  );
  await phone.screenshot({ path: `${shots}/phone-sheet.png` });
  await closeDialog(phone);
  await phone.getByRole("button", { name: /Switch space/ }).tap();
  const phoneRow = phone.locator("[data-space-picker-new]");
  await phoneRow.waitFor();
  await listShown(phone);
  const rowBox = await phoneRow.boundingBox();
  assert(rowBox && rowBox.height >= 44, `the switcher's New space is ${rowBox?.height}px tall`);
  await phone.screenshot({ path: `${shots}/phone-switcher.png` });
  await phoneRow.tap();
  await sheet.waitFor();
  assert.equal(await opened(phone), 2);
  console.log("new-space: ok");
} finally {
  await browser.close();
}
