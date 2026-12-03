/**
 * Ticket #185: a brand-new cloud computer opens to onboarding, not "No spaces yet"; the five steps work at 1280px and
 * 390px, light and dark; leaving and coming back resumes at the same step; and the first space, made before the base
 * image finished downloading, waits with progress and then starts by itself. Start Vite in apps/ui, then run this
 * with --base <vite address> --shots <folder> (and --chromium <binary> if Playwright has no browser installed).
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
const base = arg("base") ?? "http://127.0.0.1:5173";

const SIZES = { desktop: { width: 1280, height: 800 }, phone: { width: 390, height: 844 } } as const;
const h1 = (page: Page, name: string) =>
  page.getByRole("heading", { level: 1, name }).waitFor({ timeout: 15_000 });

async function shoot(page: Page, name: string) {
  await page.waitForTimeout(400);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(overflow, false, `${name} scrolls sideways`);
  await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });
}

const browser = await chromium.launch({ executablePath: arg("chromium"), args: ["--no-sandbox"] });
try {
  for (const [size, viewport] of Object.entries(SIZES))
    for (const theme of ["light", "dark"]) {
      const tag = `${size}-${theme}`;
      const page = await browser.newPage({ viewport, colorScheme: theme as "light" | "dark" });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      const open = (fresh: boolean) =>
        page.goto(`${base}/e2e/first-run.html?theme=${theme}${fresh ? "&fresh" : ""}`);

      // A new computer: `/` goes straight to Welcome, with the base image downloading underneath.
      await open(true);
      await h1(page, "Welcome to your TurnPanel");
      assert.equal(await page.getByText("No spaces yet").count(), 0);
      assert.equal(await page.getByText(/Coming in this build/i).count(), 0);
      await page.getByText("Step 1 of 5: Welcome").waitFor({ state: "attached" });
      await page.getByRole("region", { name: "Sandbox download" }).waitFor();
      await shoot(page, `${tag}-1-welcome`);
      await page.getByRole("button", { name: "Get started" }).click();

      // The first space, made while the image is still downloading.
      await h1(page, "Agents and the first space");
      await page.getByText("Step 2 of 5: First space").waitFor({ state: "attached" });
      await page.getByLabel(/^Description/).fill("Launch work for the spring catalogue");
      await shoot(page, `${tag}-2-first-space`);
      await page.getByRole("button", { name: "Create the space" }).click();
      await page.getByRole("button", { name: "Continue" }).waitFor();

      // Coming back: the server's record resumes at the agents, and nothing is made twice.
      await open(false);
      await h1(page, "Connect your agents");
      await page.getByText("Step 3 of 5: Agents").waitFor({ state: "attached" });
      assert(
        await page.getByRole("button", { name: "Continue" }).isDisabled(),
        "Continue waits for an agent",
      );
      await shoot(page, `${tag}-3-agents`);
      await page.evaluate(() => (window as unknown as { fixture: { signIn(): void } }).fixture.signIn());
      await page.getByText("Connected · ada@example.org").waitFor();
      await page.getByRole("region", { name: "Default for new jobs" }).waitFor();
      await shoot(page, `${tag}-3-agents-connected`);
      await page.getByRole("button", { name: "Continue" }).click();

      // The team: two at once, a role each.
      await h1(page, "Invite your team");
      await page.getByLabel(/^Email addresses/).fill("priya@example.org, lee@example.org");
      await page.getByRole("button", { name: "Add to the list" }).click();
      await page.getByRole("button", { name: "Send 2 invitations" }).click();
      await page.getByRole("button", { name: "Copy link" }).first().waitFor();
      await shoot(page, `${tag}-4-invite`);
      await page.getByRole("button", { name: "Continue" }).click();

      // Done, then the space's composer with the suggested prompt: preparing, then running by itself.
      await h1(page, "Your organization is ready");
      await page.getByText("Step 5 of 5: Ready").waitFor({ state: "attached" });
      await shoot(page, `${tag}-5-done`);
      await page.getByRole("button", { name: "Start your first job" }).click();
      const preparing = page.getByText(/Preparing the space environment… \d+%/);
      if (await preparing.count()) await shoot(page, `${tag}-6-space-preparing`);
      await page.getByText("Space running").waitFor({ timeout: 60_000 });
      assert.match(await page.locator("textarea").inputValue(), /what you can do here/);
      await shoot(page, `${tag}-7-space-started`);
      assert.deepEqual(errors, [], `${tag}: no page errors`);
      await page.close();
    }
  console.log("first-run onboarding review passed");
} finally {
  await browser.close();
}
