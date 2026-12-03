import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  accountCodeEmail,
  invitationEmail,
  notificationEmail,
  passwordResetEmail,
} from "./email-templates.js";

describe("HTML email templates", () => {
  it("embeds the same TurnPanel mark as the app", () => {
    const logo = readFileSync(new URL("../../../ui/public/brand/brand-icon-32.png", import.meta.url));
    const email = invitationEmail(
      "Northstar Studio",
      "https://example.org/invite/sample",
      "lee@example.org",
      false,
    );
    expect(email.html).toContain(`src="data:image/png;base64,${logo.toString("base64")}"`);
  });

  it("escapes interpolated text and invitation link attributes", () => {
    const name = "<img src=x>";
    const url = "https://example.org/invite?token=sample&mode=account";
    const email = invitationEmail(name, url, "lee@example.org", true);
    expect(email.text).toContain(name);
    expect(email.html).toContain("Join &lt;img src=x&gt;");
    expect(email.html).not.toContain("<img src=x>");
    expect(email.html).toContain('href="https://example.org/invite?token=sample&amp;mode=account"');
  });

  it("renders every batch item and only makes web URLs actionable", () => {
    const email = notificationEmail([
      { title: "One", body: "First line\nSecond line", url: "https://example.org/jobs/sample" },
      { title: "Two", body: "Done", url: "javascript:alert(1)" },
    ]);
    expect(email.html).toContain("First line<br>Second line");
    expect(email.html).toContain(">Two</h2>");
    expect(email.html).toContain('href="https://example.org/jobs/sample"');
    expect(email.html).not.toContain("javascript:");
  });

  it("gives the reset email one button to the link, its lifetime and what to do if it wasn't asked for", () => {
    const url = "https://example.org/reset-password?token=sample&x=1";
    const email = passwordResetEmail(url, 30, "Northstar Studio");
    expect(email.subject).toBe("Reset your TurnPanel password");
    expect(email.text).toContain(url);
    expect(email.text).toContain("expires in 30 minutes");
    expect(email.html).toContain('href="https://example.org/reset-password?token=sample&amp;x=1"');
    expect(email.html).toContain("Choose a new password");
    expect(email.html).toContain("Northstar Studio");
    expect(email.html).toContain("you can ignore this email");
  });

  it("words each code by what it is for and keeps the code whole in the text part", () => {
    const signIn = accountCodeEmail("483729", "sign-in");
    expect(signIn.subject).toBe("Your TurnPanel sign-in code");
    expect(signIn.text).toContain("\n483729\n");
    expect(signIn.html).toContain("483&nbsp;729");
    expect(accountCodeEmail("483729", "verify-email").subject).toBe("Confirm your email for TurnPanel");
  });

  it("has night colours for mail clients in dark mode", () => {
    const { html } = accountCodeEmail("483729", "sign-in");
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    expect(html).toContain("@media (prefers-color-scheme: dark)");
    expect(html).toContain('class="tp-sheet"');
  });
});
