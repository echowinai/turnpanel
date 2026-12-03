import { loadServerConfig, type ServerConfig } from "@turnpanel/config";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeAddon, fakeAddonClient, startFakeAddon } from "../addon/testing/fake-addon.js";
import { Mail } from "./mail.js";

/**
 * The mail transport (notifications.md section 3): SMTP by default, or with `mail_transport = turnpanel` the
 * add-on's mail bridge (addon.md section 9a) behind the same `send({ to, subject, text })`, its refusals in words.
 */

const TOKEN = "acct-token-example-1";
let fake: FakeAddon | undefined;
const closeFake = async () => {
  await fake?.close();
  fake = undefined;
};
afterEach(closeFake);

async function rig(env: Record<string, string> = {}, o: { noAddon?: boolean; connected?: boolean } = {}) {
  fake = o.noAddon ? undefined : await startFakeAddon();
  const config: ServerConfig = loadServerConfig({
    env: { TURNPANEL_DATA_DIR: "/tmp/x", TURNPANEL_MAIL_TRANSPORT: "turnpanel", ...env },
    platform: "linux",
    home: "/tmp/x",
  });
  const connected = o.connected ?? true;
  const mail = new Mail({
    config: () => config,
    addon: fakeAddonClient(fake),
    account: { info: { connected }, deviceToken: async () => (connected ? TOKEN : undefined) },
    now: () => new Date("2026-11-11T09:00:00Z"),
  });
  return { mail, config };
}

describe("the TurnPanel mail transport", () => {
  it("sends through the add-on's bridge with the account token, the kind and the reply address", async () => {
    const { mail } = await rig();
    const sender = mail.sender();
    expect(sender).toBeDefined();
    await sender?.send({ to: "lee@example.org", subject: "x".repeat(250), text: "Long." });
    expect((fake as FakeAddon).state.mail.shift()?.message.subject).toBe("x".repeat(200));
    await sender?.send({
      to: "lee@example.org",
      subject: "You're invited\r\nBcc: someone@example.net",
      text: "Open this link.",
      kind: "invitation",
      replyTo: "sam@example.org",
    });
    // Notifications say nothing about their kind and go as notifications.
    await sender?.send({ to: "lee@example.org", subject: "A job needs you", text: "Open it." });
    const sent = (fake as FakeAddon).state.mail;
    expect(sent.map((m) => m.account)).toEqual([TOKEN, TOKEN]);
    expect(sent[0]?.message).toEqual({
      to: ["lee@example.org"],
      subject: "You're invited Bcc: someone@example.net",
      text: "Open this link.",
      kind: "invitation",
      replyTo: "sam@example.org",
    });
    expect(sent[1]?.message).toMatchObject({ kind: "notification" });
    expect(mail.bridge()).toMatchObject({ unavailable: null, lastSentAt: "2026-11-11T09:00:00.000Z" });
  });

  it("includes HTML only when supported by the bridge", async () => {
    const { mail } = await rig();
    const message = { to: "lee@example.org", subject: "Hello", text: "Hi", html: "<p>Hi</p>" };
    await mail.sender()?.send(message);
    const addon = fake as FakeAddon;
    expect(addon.state.mail[0]?.message).not.toHaveProperty("html");

    addon.state.features.push("mail-html");
    await mail.sender()?.send(message);
    expect(addon.state.mail[1]?.message).toMatchObject({ html: message.html, text: message.text });
  });

  it("sends sign-in codes through the bridge only when the add-on sends that kind", async () => {
    const { mail } = await rig();
    const addon = fake as FakeAddon;
    // An older add-on would refuse every code, so codes count as not sendable and nobody is asked for one.
    expect(mail.sender()).toBeDefined();
    expect(mail.codeSender()).toBeUndefined();
    expect(mail.codeUnavailable()).toMatch(/doesn't send sign-in codes/);

    addon.state.features.push("mail-sign-in-code");
    expect(mail.codeUnavailable()).toBeUndefined();
    await mail
      .codeSender()
      ?.send("lee@example.org", "Your TurnPanel sign-in code", "123456", "<p>123456</p>");
    expect(addon.state.mail.at(-1)?.message).toMatchObject({ kind: "sign_in_code", to: ["lee@example.org"] });

    // Without any email at all, codes can't be sent either, and the reason is email's own.
    const smtp = await rig({ TURNPANEL_MAIL_TRANSPORT: "smtp" });
    expect(smtp.mail.codeSender()).toBeUndefined();
    expect(smtp.mail.codeUnavailable()).toMatch(/Email isn't set up/);
  });

  it("says when the allowance is used up, and Health sees it until the reset", async () => {
    const { mail } = await rig();
    (fake as FakeAddon).state.mailLimitedUntil = "2026-11-12T00:00:00Z";
    await expect(
      mail.sender()?.send({ to: "lee@example.org", subject: "Hello", text: "Hi" }),
    ).rejects.toMatchObject({
      code: "rate_limited",
      message: expect.stringContaining(
        "allowance for notifications through TurnPanel is used up until 2026-11-12T00:00:00Z",
      ),
    });
    expect(mail.bridge()?.limitedUntil).toBe("2026-11-12T00:00:00Z");
  });

  it("turns forbidden into what happened and what to do", async () => {
    const { mail } = await rig();
    const state = (fake as FakeAddon).state;
    const send = () => mail.sender()?.send({ to: "lee@example.org", subject: "Hello", text: "Hi" });
    state.mailRefused = "suppressed";
    await expect(send()).rejects.toMatchObject({
      code: "forbidden",
      message: expect.stringContaining("won't send email to lee@example.org"),
    });
    // One address refused isn't the bridge's problem.
    expect(mail.bridge()?.problem).toBeNull();
    state.mailRefused = "not_cloud";
    await expect(send()).rejects.toMatchObject({
      message: expect.stringContaining("only for TurnPanel Cloud computers. Set mail_transport to smtp"),
    });
    expect(mail.bridge()?.problem).toMatch(/only for TurnPanel Cloud computers/);
    state.mailRefused = null;
    await send();
    expect(mail.bridge()?.problem).toBeNull();
  });

  it("sends the test email as kind test and reports the bridge's answer", async () => {
    const { mail } = await rig();
    expect(await mail.sendTest("sam@example.org")).toEqual({
      ok: true,
      reply: "Accepted by TurnPanel's mail bridge (mail_1).",
      error: null,
    });
    expect((fake as FakeAddon).state.mail[0]?.message).toMatchObject({
      kind: "test",
      to: ["sam@example.org"],
    });
    (fake as FakeAddon).state.mailLimitedUntil = "2026-11-12T00:00:00Z";
    expect(await mail.sendTest("sam@example.org")).toMatchObject({
      ok: false,
      error: expect.stringMatching(/used up/),
    });
  });

  it("is off, saying why, without the add-on's mail feature, without the account, or in air-gapped mode", async () => {
    const none = await rig({}, { noAddon: true });
    expect(none.mail.sender()).toBeUndefined();
    expect(none.mail.unavailable()).toMatch(/needs the TurnPanel add-on/);
    const old = await rig();
    (fake as FakeAddon).state.features = ["account", "signin"];
    // The fake client reads the features each call, as the manager's hello would after an update.
    expect(old.mail.unavailable()).toMatch(/needs the TurnPanel add-on with its mail bridge/);
    await closeFake();
    expect((await rig({}, { connected: false })).mail.unavailable()).toMatch(
      /connected to its TurnPanel account/,
    );
    await closeFake();
    const gapped = await rig({ TURNPANEL_AIR_GAP: "on" });
    expect(gapped.mail.unavailable()).toMatch(/air-gapped/i);
    expect(gapped.mail.bridge()?.unavailable).toMatch(/air-gapped/i);
  });
});

describe("the SMTP transport", () => {
  it("is the default, uses the SMTP settings, and has no bridge to report", async () => {
    const { mail } = await rig({
      TURNPANEL_MAIL_TRANSPORT: "smtp",
      TURNPANEL_SMTP_HOST: "mail.example.org",
      TURNPANEL_SMTP_FROM: "turnpanel@example.org",
    });
    expect(mail.transport()).toBe("smtp");
    expect(mail.smtpSettings()).toMatchObject({ host: "mail.example.org", port: 587 });
    expect(mail.sender()).toBeDefined();
    expect(mail.bridge()).toBeNull();
    expect((await rig({ TURNPANEL_MAIL_TRANSPORT: "smtp" })).mail.sender()).toBeUndefined();
  });
});
