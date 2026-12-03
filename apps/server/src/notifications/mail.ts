import { ApiError } from "@turnpanel/api";
import type { ServerConfig } from "@turnpanel/config";
import type { AddonClient } from "../addon/client.js";
import type { AddonFeature, MailKind } from "../addon/protocol.js";
import { testEmail } from "./email-templates.js";
import { createSmtp, type Smtp, type SmtpMessage, type SmtpSettings } from "./smtp.js";

/**
 * Where the organization's email goes (notifications.md section 3): its own SMTP server, or with `mail_transport =
 * turnpanel` the TurnPanel add-on's mail bridge (addon.md section 9a), which sends as the connected account. Both
 * are the same `Smtp` seam, `send({ to, subject, text })`, so invitations, notifications and the test email don't
 * know which one they used. The bridge's refusals come back as errors in plain words, and the last of them is kept
 * for Health's `workspace.mail`.
 */

export interface MailDeps {
  config: () => ServerConfig;
  addon: AddonClient;
  account: { info: { connected: boolean }; deviceToken(): Promise<string | undefined> };
  now?: () => Date;
}

/** What Health reports about the bridge. */
export interface MailBridgeState {
  /** Why the bridge can't send right now, or null. */
  unavailable: string | null;
  /** The allowance is used up until then (the last `rate_limited` answer), or null. */
  limitedUntil: string | null;
  /** The last refusal that stops every mail (such as `not_cloud`), or null once one is sent again. */
  problem: string | null;
  lastSentAt: string | null;
}

/** Kinds the bridge sends only once the add-on lists the feature for them; the rest it always sends. */
const BRIDGE_FEATURE: Partial<Record<MailKind, AddonFeature>> = {
  password_reset: "mail-password-reset",
  sign_in_code: "mail-sign-in-code",
};

const BRIDGE_REASON: Record<string, string> = {
  not_cloud:
    "TurnPanel's mail bridge sends only for TurnPanel Cloud computers. Set mail_transport to smtp and set up your own mail server.",
  not_allowed: "TurnPanel's mail bridge doesn't send this kind of email.",
};

export class Mail {
  private smtpCache: { key: string; smtp: Smtp } | undefined;
  private limitedUntil: string | null = null;
  private problem: string | null = null;
  private lastSentAt: string | null = null;

  constructor(private readonly d: MailDeps) {}

  transport(): "smtp" | "turnpanel" {
    return this.d.config().values.mailTransport === "turnpanel" ? "turnpanel" : "smtp";
  }

  /** The SMTP settings in force, when SMTP is the transport and it is set up. */
  smtpSettings(): SmtpSettings | undefined {
    const v = this.d.config().values;
    if (this.transport() !== "smtp" || !v.smtpHost || !v.smtpFrom) return undefined;
    return {
      host: v.smtpHost,
      port: v.smtpPort ?? 587,
      security: v.smtpSecurity ?? "starttls",
      username: v.smtpUsername,
      password: v.smtpPassword,
      from: v.smtpFrom,
    };
  }

  /** Why no email can be sent right now, or undefined when it can. */
  unavailable(): string | undefined {
    if (this.transport() === "smtp")
      return this.smtpSettings()
        ? undefined
        : "Email isn't set up, so notifications and invitations can't be emailed.";
    if (this.d.config().values.airGap === true)
      return "Air-gapped mode is on, so TurnPanel's mail bridge sends nothing.";
    if (this.d.addon.presence() !== "present" || !this.d.addon.has("mail"))
      return "Sending email through TurnPanel needs the TurnPanel add-on with its mail bridge.";
    if (!this.d.account.info.connected)
      return "Sending email through TurnPanel needs this organization connected to its TurnPanel account.";
    return undefined;
  }

  /**
   * Whether mail of this kind can go out now. SMTP sends anything; the bridge sends password resets and sign-in codes
   * only when the add-on says it does (`mail-password-reset`, `mail-sign-in-code`), so Forgot password and the emailed
   * code aren't offered where their email would be refused.
   */
  sends(kind: MailKind): boolean {
    if (this.unavailable()) return false;
    const feature = BRIDGE_FEATURE[kind];
    if (this.transport() === "smtp" || !feature) return true;
    return this.d.addon.has(feature);
  }

  /** The sender in force now, or undefined when email is off; settings changes apply without a restart. */
  sender(): Smtp | undefined {
    if (this.unavailable()) return undefined;
    if (this.transport() === "turnpanel") return { send: (m) => this.bridgeSend(m).then(() => undefined) };
    const settings = this.smtpSettings() as SmtpSettings;
    const key = JSON.stringify(settings);
    if (this.smtpCache?.key !== key) this.smtpCache = { key, smtp: createSmtp(settings) };
    return this.smtpCache.smtp;
  }

  /**
   * The sender for sign-in and confirmation codes (identity.md section 3.2), or undefined when they can't be emailed.
   * An add-on that doesn't send `sign_in_code` would refuse every code, and a step nobody can pass locks people out.
   */
  codeSender(): { send(to: string, subject: string, text: string, html: string): Promise<void> } | undefined {
    const sender = this.sender();
    if (!sender || !this.sends("sign_in_code")) return undefined;
    return {
      send: (to, subject, text, html) => sender.send({ to, subject, text, html, kind: "sign_in_code" }),
    };
  }

  /** Why codes can't be emailed now, or undefined when they can. */
  codeUnavailable(): string | undefined {
    const off = this.unavailable();
    if (off) return off;
    if (!this.sends("sign_in_code"))
      return "The TurnPanel add-on's mail bridge here doesn't send sign-in codes yet. Update the add-on, or set up SMTP.";
    return undefined;
  }

  /** Settings' "Send test email" through the bridge, with what it answered. */
  async sendTest(to: string): Promise<{ ok: boolean; reply: string; error: string | null }> {
    try {
      const { id } = await this.bridgeSend({
        to,
        ...testEmail(),
        kind: "test",
      });
      return { ok: true, reply: `Accepted by TurnPanel's mail bridge (${id}).`, error: null };
    } catch (err) {
      const message = (err as Error).message;
      return { ok: false, reply: message, error: message };
    }
  }

  bridge(): MailBridgeState | null {
    if (this.transport() !== "turnpanel") return null;
    const now = (this.d.now?.() ?? new Date()).toISOString();
    if (this.limitedUntil && this.limitedUntil <= now) this.limitedUntil = null;
    return {
      unavailable: this.unavailable() ?? null,
      limitedUntil: this.limitedUntil,
      problem: this.problem,
      lastSentAt: this.lastSentAt,
    };
  }

  private async bridgeSend(m: SmtpMessage & { kind?: MailKind }): Promise<{ id: string }> {
    const off = this.unavailable();
    if (off) throw new ApiError("unavailable", off);
    const token = await this.d.account.deviceToken();
    if (!token)
      throw new ApiError(
        "unavailable",
        "Sending email through TurnPanel needs this organization connected to its TurnPanel account.",
      );
    try {
      const sent = await this.d.addon.mailSend(token, {
        to: [m.to],
        // A subject is one line, as for SMTP, and the bridge takes at most 200 characters of it.
        subject: [...m.subject.replace(/[\r\n]+/g, " ")].slice(0, 200).join(""),
        text: m.text,
        ...(m.html && this.d.addon.has("mail-html") ? { html: m.html } : {}),
        kind: m.kind ?? "notification",
        ...(m.replyTo ? { replyTo: m.replyTo } : {}),
      });
      this.lastSentAt = (this.d.now?.() ?? new Date()).toISOString();
      this.limitedUntil = null;
      this.problem = null;
      return sent;
    } catch (err) {
      throw this.bridgeError(err, m.to);
    }
  }

  /** The bridge's refusals in words that say what happened and what to do. */
  private bridgeError(err: unknown, to: string): Error {
    if (!(err instanceof ApiError)) return err as Error;
    const details = (err.details ?? {}) as { resetAtUtc?: unknown; reason?: unknown; kind?: unknown };
    if (err.code === "rate_limited") {
      const reset = typeof details.resetAtUtc === "string" ? details.resetAtUtc : null;
      // The allowance is per kind: invitations have their own, notifications and tests share one.
      const which = details.kind === "invitation" ? "invitations" : details.kind ? "notifications" : "email";
      this.limitedUntil = reset;
      return new ApiError(
        "rate_limited",
        `This organization's allowance for ${which} through TurnPanel is used up${reset ? ` until ${reset}` : " for now"}, so this email wasn't sent. Try again after that; invitation links can be shared by hand meanwhile.`,
        reset ? { resetAtUtc: reset } : undefined,
      );
    }
    if (err.code === "forbidden") {
      const reason = typeof details.reason === "string" ? details.reason : "";
      if (reason === "suppressed")
        return new ApiError(
          "forbidden",
          `TurnPanel won't send email to ${to}: earlier email to that address bounced or was marked as spam. Ask them for another address, or share the link by hand.`,
          { reason },
        );
      const words = BRIDGE_REASON[reason] ?? `TurnPanel's mail bridge refused the email: ${err.message}`;
      if (reason === "not_cloud") this.problem = words;
      return new ApiError("forbidden", words, { reason });
    }
    return err;
  }
}
