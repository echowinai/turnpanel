/**
 * Local copy of apps/server/src/notifications/email-templates.ts for this preview app, which runs in a
 * space and cannot import the server's module. Keep the two in sync when the server's templates change;
 * apps/server/src/notifications/email-templates.test.ts is the source of truth for their content.
 */

/** Multipart content shared by the mail senders and the Email templates preview. */
export interface EmailContent {
  subject: string;
  text: string;
  html: string;
}

export const accountCodeLifetimeSeconds = 10 * 60;

// Daylight colors in sRGB for mail clients that cannot resolve TurnPanel's CSS tokens.
const palette = {
  sheet: "#ffffff",
  frame: "#f2f4f9",
  well: "#edf2ff",
  line: "#e0e5ef",
  ink: "#171d2d",
  muted: "#505a70",
  primary: "#3455db",
  primaryInk: "#2543b4",
  success: "#146250",
  successWell: "#e8f6ef",
};

// Night colors for mail clients that honour prefers-color-scheme; the rest keep the daylight ones above.
const darkStyle = `<style>
:root{color-scheme:light dark;supported-color-schemes:light dark;}
@media (prefers-color-scheme: dark){
.tp-frame{background:#0e121c !important;}
.tp-sheet{background:#171c29 !important;border-color:#2a3144 !important;border-top-color:#7d97ff !important;}
.tp-ink{color:#e7ebf4 !important;}
.tp-muted{color:#a2abc0 !important;}
.tp-accent{color:#a9bbff !important;}
.tp-well{background:#1f2846 !important;color:#c9d5ff !important;}
.tp-success{background:#12302a !important;color:#8fdcbf !important;}
.tp-line{border-top-color:#2a3144 !important;}
}
</style>`;

// Embedded copy of apps/ui/public/brand/brand-icon-32.png for the preview and email.
const logo =
  "data:image/png;base64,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";

const font = "'Instrument Sans', 'Segoe UI', Arial, sans-serif";
const headingFont = `'Bricolage Grotesque', ${font}`;

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );
}

function paragraph(value: string): string {
  return `<p class="tp-ink" style="margin:0 0 16px;font:16px/1.55 ${font};color:${palette.ink};overflow-wrap:anywhere;">${escapeHtml(value).replace(/\r\n?|\n/g, "<br>")}</p>`;
}

function action(label: string, url: string): string {
  let link: URL;
  try {
    link = new URL(url);
  } catch {
    return "";
  }
  if (link.protocol !== "https:" && link.protocol !== "http:") return "";
  return `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:8px 0 20px;"><tr>
<td bgcolor="${palette.primary}" style="background:${palette.primary};border-radius:10px;"><a href="${escapeHtml(link.href)}" style="display:inline-block;border:13px solid ${palette.primary};border-left-width:18px;border-right-width:18px;border-radius:10px;background:${palette.primary};color:${palette.sheet};font:600 15px/1.2 ${font};text-decoration:none;">${escapeHtml(label)}</a></td>
</tr></table>`;
}

function notice(value: string, success = false): string {
  return `<table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="margin:0 0 20px;"><tr>
<td class="${success ? "tp-success" : "tp-well"}" bgcolor="${success ? palette.successWell : palette.well}" style="background:${success ? palette.successWell : palette.well};padding:14px 16px;border-radius:10px;color:${success ? palette.success : palette.primaryInk};font:600 14px/1.5 ${font};">${escapeHtml(value)}</td>
</tr></table>`;
}

function renderEmail({
  subject,
  category,
  title,
  text,
  content,
  footer = "This email was sent by TurnPanel.",
}: {
  subject: string;
  category: string;
  title: string;
  text: string;
  content: string;
  footer?: string;
}): EmailContent {
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${escapeHtml(subject)}</title>${darkStyle}</head>
<body class="tp-frame" style="margin:0;background:${palette.frame};">
<table class="tp-frame" role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${palette.frame}" style="background:${palette.frame};table-layout:fixed;">
<tr><td align="center" style="padding:24px 12px;">
<!--[if mso]><table role="presentation" width="560" align="center" cellspacing="0" cellpadding="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" align="center" style="max-width:560px;margin:0 auto;table-layout:fixed;text-align:left;">
<tr><td class="tp-ink" style="padding:0 4px 16px;font:700 21px/1.2 ${headingFont};color:${palette.ink};letter-spacing:-0.5px;">
<img src="${logo}" alt="" width="28" height="28" style="display:inline-block;width:28px;height:28px;border:0;border-radius:6px;vertical-align:middle;margin-right:8px;"> TurnPanel
</td></tr>
<tr><td class="tp-sheet" bgcolor="${palette.sheet}" style="background:${palette.sheet};padding:28px 24px 12px;border:1px solid ${palette.line};border-top:4px solid ${palette.primary};border-radius:16px;">
<p class="tp-accent" style="margin:0 0 10px;font:700 13px/1.4 ${font};color:${palette.primaryInk};">${escapeHtml(category)}</p>
<h1 class="tp-ink" style="margin:0 0 16px;font:700 32px/1.12 ${headingFont};letter-spacing:-0.9px;color:${palette.ink};overflow-wrap:anywhere;">${escapeHtml(title)}</h1>
${content}
</td></tr>
<tr><td class="tp-muted" style="padding:16px 4px 0;color:${palette.muted};font:13px/1.5 ${font};">${escapeHtml(footer)}</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table>
</body></html>`;
  return { subject, text, html };
}

/** What an emailed code is for: signing in (alone or after a password), or proving an email. Resets are links. */
export type AccountCodePurpose = "sign-in" | "verify-email";

const CODE_WORDS: Record<AccountCodePurpose, { subject: string; title: string; instructions: string }> = {
  "sign-in": {
    subject: "Your TurnPanel sign-in code",
    title: "Your sign-in code",
    instructions: "Enter this code on the sign-in page to finish signing in to TurnPanel.",
  },
  "verify-email": {
    subject: "Confirm your email for TurnPanel",
    title: "Confirm your email",
    instructions: "Enter this code on the page you just joined from to confirm this is your email address.",
  },
};

export function accountCodeEmail(otp: string, purpose: AccountCodePurpose): EmailContent {
  const words = CODE_WORDS[purpose];
  const expiry = `This code works once and expires in ${accountCodeLifetimeSeconds / 60} minutes. Never share it: TurnPanel will never ask you for it.`;
  const footer =
    "If you didn't just try to sign in, you can ignore this email. If it keeps coming, change your password.";
  // Grouped in threes so it reads at a glance; the text part keeps it whole for copying.
  const spaced = otp.length === 6 ? `${otp.slice(0, 3)}&nbsp;${otp.slice(3)}` : escapeHtml(otp);
  const code = `<p class="tp-well" style="margin:0 0 16px;padding:20px 12px;text-align:center;background:${palette.well};color:${palette.primaryInk};border-radius:12px;font:700 34px/1.2 'SFMono-Regular','Menlo','Consolas','Courier New',monospace;letter-spacing:6px;">${spaced}</p>`;
  return renderEmail({
    subject: words.subject,
    category: "Account security",
    title: words.title,
    text: `${[words.instructions, otp, expiry, footer].join("\n\n")}\n`,
    content: paragraph(words.instructions) + code + paragraph(expiry),
    footer,
  });
}

/**
 * The email Forgot password sends (identity.md section 6, "Password reset"): one button to the reset page, how long the
 * link lasts, and what to do if the person didn't ask. `org` names the organization when it has a name.
 */
export function passwordResetEmail(link: string, minutes: number, org: string | null): EmailContent {
  const intro = org
    ? `Someone asked to reset the password for your ${org} account on TurnPanel.`
    : "Someone asked to reset the password for your TurnPanel account.";
  const instructions = "Choose a new password with the button below.";
  const expiry = `This link works once and expires in ${minutes} minutes.`;
  const footer =
    "If you didn't ask for this, you can ignore this email. Your password stays the same until someone uses the link.";
  return renderEmail({
    subject: "Reset your TurnPanel password",
    category: "Account security",
    title: "Reset your password",
    text: `${[intro, instructions, link, expiry, footer].join("\n\n")}\n`,
    content:
      paragraph(intro) + paragraph(instructions) + action("Choose a new password", link) + notice(expiry),
    footer,
  });
}

export function invitationEmail(
  org: string | null,
  link: string,
  recipient: string,
  accountOnly: boolean,
): EmailContent {
  const intro = org
    ? `You've been invited to join ${org} on TurnPanel.`
    : "You've been invited to join an organization on TurnPanel.";
  const instructions = accountOnly
    ? `Open the invitation and sign in with the TurnPanel account for ${recipient}. If you need an account, create one using that email address.`
    : "Open the invitation to accept and set up your sign-in.";
  const expiry = "This invitation works once and expires in 7 days.";
  const footer = "If you weren't expecting this invitation, you can ignore this email.";
  return renderEmail({
    subject: org ? `You're invited to join ${org} on TurnPanel` : "You're invited to TurnPanel",
    category: "Organization invitation",
    title: org ? `Join ${org}` : "You're invited to TurnPanel",
    text: `${[intro, instructions, link, `${expiry} ${footer}`].join("\n\n")}\n`,
    content: paragraph(instructions) + action("Accept invitation", link) + notice(expiry),
    footer,
  });
}

export function testEmail(): EmailContent {
  const text =
    "Your TurnPanel organization sent this test email. If you received it, email delivery is working.";
  return renderEmail({
    subject: "TurnPanel test email",
    category: "Organization settings",
    title: "Email delivery is working",
    text: `${text}\n`,
    content:
      paragraph("Your TurnPanel organization sent this message to check its email settings.") +
      notice("Test email received", true),
  });
}

export function notificationEmail(
  items: readonly { title: string; body?: string | null; url?: string }[],
): EmailContent {
  const batch = items.length > 1;
  const subject = batch ? `${items.length} new notifications from TurnPanel` : (items[0]?.title ?? "");
  const content = items
    .map(
      ({ title, body, url }, index) =>
        (index
          ? `<hr class="tp-line" style="border:0;border-top:1px solid ${palette.line};margin:0 0 16px;">`
          : "") +
        (batch
          ? `<h2 class="tp-ink" style="margin:0 0 8px;font:700 18px/1.3 ${headingFont};color:${palette.ink};overflow-wrap:anywhere;">${escapeHtml(title)}</h2>`
          : "") +
        (body ? paragraph(body) : "") +
        (url ? action("Open in TurnPanel", url) : ""),
    )
    .join("");
  return renderEmail({
    subject,
    category: batch ? "Notification digest" : "Notification",
    title: batch ? `${items.length} new notifications` : subject,
    text: `${items.map(({ title, body, url }) => [title, body, url].filter(Boolean).join("\n")).join("\n\n")}\n`,
    content,
  });
}
