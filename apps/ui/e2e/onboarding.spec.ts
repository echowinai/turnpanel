/**
 * Smoke test for the setup pages against a real server. Not part of the Vitest run.
 *
 *   node apps/ui/e2e/onboarding.spec.ts --base http://127.0.0.1:47450 --token <setup token>
 *
 * The server must be fresh (no owner) and should see a v1 fixture install so the import page appears.
 * Optional: --chromium <path to a chromium or chrome-headless-shell binary>, --shots <folder> to save
 * a screenshot of every page at 1280x800 and 390x844.
 */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium, type Page } from "playwright";

const arg = (name: string): string | undefined => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
};
const base = arg("base") ?? "http://127.0.0.1:47450";
const token = arg("token") ?? "";
const shots = arg("shots");
if (shots) mkdirSync(shots, { recursive: true });
const SIZES = { desktop: { width: 1280, height: 800 }, phone: { width: 390, height: 844 } } as const;

const browser = await chromium.launch({ executablePath: arg("chromium") });

async function shoot(page: Page, name: string) {
  if (!shots) return;
  for (const [label, size] of Object.entries(SIZES)) {
    await page.setViewportSize(size);
    await page.waitForTimeout(500);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(overflow, false, `${name} scrolls sideways at ${label} width`);
    await page.screenshot({ path: `${shots}/${name}-${label}.png` });
  }
  await page.setViewportSize(SIZES.desktop);
}

const h1 = (page: Page, text: string) =>
  page.getByRole("heading", { level: 1, name: text }).waitFor({ timeout: 10_000 });

async function focusIsOnHeading(page: Page) {
  const tag = await page.evaluate(() => document.activeElement?.tagName);
  assert.equal(tag, "H1", "focus should be on the page heading");
}

try {
  const page = await browser.newPage({ viewport: SIZES.desktop });
  await page.goto(`${base}/setup${token ? `?token=${token}` : ""}`);
  await h1(page, "Set up TurnPanel");
  await focusIsOnHeading(page);
  await shoot(page, "01-welcome");

  await page.getByRole("button", { name: "Start" }).click();
  await h1(page, "Create your account");
  await page.getByLabel("Your name").fill("Sam Rivera");
  await page.getByLabel("Email").fill("sam@example.org");
  await page.getByLabel(/^Password/).fill("correct horse");
  await shoot(page, "02-owner");
  await page.getByLabel(/^Password/).fill("correct horse battery");
  await page.getByRole("button", { name: "Create account and sign in" }).click();

  await h1(page, "This machine");
  await focusIsOnHeading(page);
  await page.getByText("Base image").first().waitFor();
  await shoot(page, "03-machine");
  await page.getByRole("button", { name: /Continue|Waiting/ }).click();

  await h1(page, "Email");
  await shoot(page, "04-email");
  await page.getByRole("button", { name: "Skip for now" }).click();

  await h1(page, "Reaching it");
  await shoot(page, "05-reaching");
  await page.getByRole("button", { name: "Use the local network" }).click();

  await h1(page, "Models");
  await shoot(page, "06-models");
  await page.getByRole("button", { name: "Skip for now" }).click();

  await h1(page, "Your first space");
  await shoot(page, "07-first-space");
  await page.getByLabel(/^Name/).fill("Marketing");
  await page.getByRole("button", { name: "Create space" }).click();
  await page.getByText(/Marketing was created on/).waitFor({ timeout: 20_000 });
  await shoot(page, "08-first-space-harnesses");

  // A reload resumes from what the server says: the space exists, so this page still shows it.
  await page.reload();
  await page.getByText(/Marketing was created on/).waitFor({ timeout: 20_000 });
  await page.getByRole("button", { name: /Continue with pi|Install/ }).click();

  await h1(page, "Invite people");
  await shoot(page, "09-invite");
  await page.getByRole("button", { name: "Skip for now" }).click();

  await h1(page, "Bring over v1");
  await page.getByRole("button", { name: "Bring it over" }).waitFor();
  await shoot(page, "10-import");

  // Reloading /setup resumes at the first open page, which is the import.
  await page.goto(`${base}/setup`);
  await h1(page, "Bring over v1");

  await page.getByRole("button", { name: "Bring it over" }).click();
  await page.getByRole("button", { name: "Finish setup" }).waitFor({ timeout: 60_000 });
  await shoot(page, "12-import-report");

  // Running and failed states, with the server's own wording faked at the API edge.
  const steps = [
    { id: "survey", label: "Looking through v1", status: "done", done: 0, total: 0, message: null },
    { id: "people", label: "People", status: "done", done: 3, total: 3, message: null },
    { id: "spaces", label: "Spaces", status: "running", done: 2, total: 5, message: "Copying Budget" },
    { id: "jobs", label: "Conversations", status: "pending", done: 0, total: 0, message: null },
  ];
  const fake = (state: string, error: string | null, last: string) =>
    page.route("**/api/v1/tools/import.status", (route) =>
      route.fulfill({
        json: {
          state,
          startedAt: null,
          finishedAt: null,
          error,
          steps: steps.map((s) => (s.id === "spaces" ? { ...s, status: last } : s)),
        },
      }),
    );
  await fake("running", null, "running");
  await page.goto(`${base}/setup/import`);
  await page.getByText("Copying Budget").waitFor();
  await shoot(page, "11-import-running");
  await page.unroute("**/api/v1/tools/import.status");
  await fake("failed", "The disk is full while copying Budget. Free some space, then try again.", "failed");
  await page.goto(`${base}/setup/import`);
  await page.getByRole("button", { name: "Try again" }).waitFor();
  await shoot(page, "13-import-failed");

  // Sign-in and password-link share the treatment.
  const signedOut = await browser.newPage({ viewport: SIZES.desktop });
  await signedOut.goto(`${base}/sign-in`);
  await h1(signedOut, "Sign in");
  await shoot(signedOut, "14-sign-in");
  await signedOut.goto(`${base}/password-link?token=example`);
  await h1(signedOut, "Set your password");
  await shoot(signedOut, "15-password-link");

  console.log("onboarding smoke test passed");
} catch (error) {
  if (shots)
    for (const [i, p] of browser
      .contexts()
      .flatMap((c) => c.pages())
      .entries())
      await p.screenshot({ path: `${shots}/failure-${i}.png` });
  throw error;
} finally {
  await browser.close();
}
