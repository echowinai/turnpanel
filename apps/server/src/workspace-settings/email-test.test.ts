import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { sendTestEmail } from "./email-test.js";

let server: Server | undefined;
let message: string[];
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
});

/** A minimal SMTP server that answers each step with the reply the test gives for it. */
async function smtp(replies: { rcpt?: string; data?: string }): Promise<number> {
  message = [];
  server = createServer((socket) => {
    let inData = false;
    socket.write("220 mail.example.org ESMTP ready\r\n");
    socket.on("data", (chunk) => {
      for (const line of chunk.toString().split("\r\n").filter(Boolean)) {
        if (inData) {
          if (line === ".") {
            inData = false;
            socket.write(`${replies.data ?? "250 2.0.0 Ok: queued as 4F2A1"}\r\n`);
          } else {
            message.push(line);
          }
          continue;
        }
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === "EHLO" || verb === "HELO") socket.write("250-mail.example.org\r\n250 8BITMIME\r\n");
        else if (verb === "MAIL") socket.write("250 2.1.0 Ok\r\n");
        else if (verb === "RCPT") socket.write(`${replies.rcpt ?? "250 2.1.5 Ok"}\r\n`);
        else if (verb === "DATA") {
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (verb === "QUIT") socket.end("221 Bye\r\n");
        else socket.write("250 Ok\r\n");
      }
    });
  });
  await new Promise<void>((r) => (server as Server).listen(0, "127.0.0.1", r));
  return ((server as Server).address() as { port: number }).port;
}

const plain = { ignoreTLS: true, requireTLS: false };
const settings = (port: number) => ({
  host: "127.0.0.1",
  port,
  security: "starttls" as const,
  from: "TurnPanel <noreply@example.org>",
});

describe("sendTestEmail", () => {
  it("reports the server's own acceptance, queue id and all", async () => {
    const port = await smtp({});
    const result = await sendTestEmail(settings(port), "priya@example.org", plain);
    expect(result.ok).toBe(true);
    expect(result.reply).toContain("250 2.0.0 Ok: queued as 4F2A1");
    expect(result.error).toBeNull();
    expect(message.join("\r\n")).toContain("Content-Type: multipart/alternative");
    expect(message.join("\r\n")).toContain("Content-Type: text/plain");
    expect(message.join("\r\n")).toContain("Content-Type: text/html");
    expect(message.join("\r\n")).toContain("Content-Type: image/png");
    expect(message.join("\r\n")).toContain("Content-Disposition: inline");
  });

  it("reports the server's own refusal word for word", async () => {
    const port = await smtp({
      rcpt: "550 5.1.1 <priya@example.org>: Recipient address rejected: User unknown",
    });
    const result = await sendTestEmail(settings(port), "priya@example.org", plain);
    expect(result.ok).toBe(false);
    expect(result.reply).toContain("550 5.1.1");
    expect(result.reply).toContain("Recipient address rejected");
    expect(result.error).toContain("Check the host, port, security setting and credentials");
  });

  it("says what went wrong when nothing is listening", async () => {
    const result = await sendTestEmail({ ...settings(1), port: 1 }, "priya@example.org", plain);
    expect(result.ok).toBe(false);
    expect(result.reply.length).toBeGreaterThan(0);
  });
});
