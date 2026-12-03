import { createTransport } from "nodemailer";

export interface SmtpMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  /**
   * What the email is, for TurnPanel's mail bridge (addon.md section 9a), which sends only these kinds; SMTP
   * ignores it. Left out, it is a notification.
   */
  kind?: "invitation" | "notification" | "test" | "password_reset" | "sign_in_code";
  /** Where replies go, such as the admin who sent an invitation. */
  replyTo?: string;
}

/**
 * Sends one email. Optional: without SMTP settings, or the mail bridge with `mail_transport = turnpanel` (mail.ts),
 * there is no `Smtp` and email is off (notifications.md §3).
 */
export interface Smtp {
  send(message: SmtpMessage): Promise<void>;
}

/** The workspace's SMTP settings (identity.md §5), as the config module delivers them. */
export interface SmtpSettings {
  host: string;
  port: number;
  security: "tls" | "starttls";
  username?: string | undefined;
  password?: string | undefined;
  from: string;
}

export function createSmtp(settings: SmtpSettings): Smtp {
  const transport = createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.security === "tls",
    requireTLS: settings.security === "starttls",
    ...(settings.username ? { auth: { user: settings.username, pass: settings.password ?? "" } } : {}),
  });
  return {
    async send(message) {
      await transport.sendMail({
        from: settings.from,
        attachDataUrls: true,
        to: message.to,
        // A subject is one line; a stray newline must not become a second header.
        subject: message.subject.replace(/[\r\n]+/g, " "),
        text: message.text,
        ...(message.html ? { html: message.html } : {}),
        ...(message.replyTo ? { replyTo: message.replyTo } : {}),
      });
    },
  };
}
