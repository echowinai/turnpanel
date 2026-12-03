import { createTransport } from "nodemailer";
import { testEmail } from "../notifications/email-templates.js";

export interface EmailTestSettings {
  host: string;
  port: number;
  security: "tls" | "starttls";
  username?: string | undefined;
  password?: string | undefined;
  from: string;
}

/**
 * Sends one real test message and reports what the SMTP server said, word for word, so an admin sees
 * "535 Authentication failed" or "250 Ok: queued" instead of a guess (identity.md section 5).
 */
export async function sendTestEmail(
  settings: EmailTestSettings,
  to: string,
  /** Test seam: extra transport options, such as a plain connection to a fake server. */
  transportOptions: Record<string, unknown> = {},
): Promise<{ ok: boolean; reply: string; error: string | null }> {
  const transport = createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.security === "tls",
    requireTLS: settings.security === "starttls",
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    ...(settings.username ? { auth: { user: settings.username, pass: settings.password ?? "" } } : {}),
    ...transportOptions,
  });
  try {
    const info = await transport.sendMail({
      from: settings.from,
      attachDataUrls: true,
      to,
      ...testEmail(),
    });
    return { ok: true, reply: String(info.response ?? "Accepted"), error: null };
  } catch (err) {
    const e = err as Error & { response?: string; code?: string };
    const reply = e.response ?? e.message;
    return {
      ok: false,
      reply,
      error: `The server didn't accept the message: ${reply}. Check the host, port, security setting and credentials.`,
    };
  } finally {
    transport.close();
  }
}
