import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setReleasesBase } from "@turnpanel/config";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fakeAddonSpawn } from "./addon/testing/fake-addon.js";
import { addonMessage, signAsset } from "./reaching/signed-download.js";
import { opensslAvailable, selfSigned } from "./reaching/test-certificates.js";
import { hostCommand } from "./testing/host-command.js";
import { type OwnerServer, startOwnerServer, waitFor } from "./testing/owner-server.js";

/**
 * Workspace settings, the tunnel (through the add-on) and the base image through a whole server (config-and-air-gap.md,
 * reaching.md, base-image.md). Outside calls are a fake router: nothing here reaches the internet.
 */

vi.setConfig({ testTimeout: 40_000 });

const signer = generateKeyPairSync("ed25519");
const keyId = "test-key";
const publicKey = signer.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
const trusted = [{ keyId, publicKey }];

const imageBytes = Buffer.from("pretend this is an ext4 image".repeat(2000));
const arch = process.arch === "arm64" ? "arm64" : "amd64";

// The TurnPanel add-on: its bytes are only checked against the signed hash; the fake spawn runs a fake add-on
// in this process on the socket the manager names, with the account and tunnel answers TurnPanel would give.
const addonBytes = Buffer.from("pretend this is the add-on binary".repeat(50));
const ADDON_BASE = "https://addon.example.org/manifests";
const addonProcesses = fakeAddonSpawn({ onStart: () => ({ device: "connected" }) });
const addon = {
  manifestUrl: () => ADDON_BASE,
  publicKeys: () => trusted,
  official: () => true,
  spawn: addonProcesses.spawn,
};
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const calls: string[] = [];

const fakeFetch: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.startsWith("http://127.0.0.1")) return fetch(input, init);
  calls.push(`${init?.method ?? "GET"} ${url}`);
  if (url === `${ADDON_BASE}/${process.platform}-${process.arch}.json`)
    return json(
      signAsset(
        {
          name: "turnpanel-addon",
          version: "1.0.0",
          url: "https://example.org/addon.bin",
          sha256: sha(addonBytes),
        },
        { keyId, privateKey: signer.privateKey },
        addonMessage,
      ),
    );
  if (url === "https://example.org/addon.bin") return new Response(addonBytes);
  if (url.endsWith(`/latest/manifest-${arch}.json`))
    return json(
      signAsset(
        {
          name: "base-image",
          version: "base-2026.11.1",
          url: "https://example.org/base.img",
          sha256: sha(imageBytes),
          size: imageBytes.length,
        },
        { keyId, privateKey: signer.privateKey },
      ),
    );
  if (url === "https://example.org/base.img")
    return new Response(imageBytes, { headers: { "content-length": String(imageBytes.length) } });
  return new Response("not found", { status: 404 });
};

let owner: OwnerServer;
// The base image comes from the official build's releases base; a build from source has none.
beforeAll(() => setReleasesBase("https://releases.example.org/v2"));
afterAll(() => setReleasesBase(undefined));

const stoppers: (() => Promise<void>)[] = [];
afterAll(async () => {
  // Independent servers each drain their own connections on shutdown.
  await Promise.all(stoppers.map((stop) => stop()));
});

interface Settings {
  email: { host: string | null; passwordSet: boolean; configured: boolean };
  https: { mode: string; domain: string | null; status: { lastError: string | null } };
  telemetry: { enabled: boolean; sending: boolean };
  updates: { policy: string; checks: boolean; channel: string; window: { startHour: number; hours: number } };
  airGap: boolean;
  internalAllow: string[];
  allowedAddresses: string[];
  managed: { key: string; source: string }[];
}

async function audit(action: string) {
  const res = await owner.tool<{
    items: { action: string; details?: Record<string, unknown>; outcome: string }[];
  }>("audit.query", { action });
  return res.body.items;
}

describe("organization settings", () => {
  it("starts with defaults and nothing managed", async () => {
    owner = await startOwnerServer({
      server: { outside: { fetch: fakeFetch, imageKeys: trusted, addon: { ...addon, fetch: fakeFetch } } },
    });
    stoppers.push(() => owner.server.stop());
    const got = await owner.tool<Settings>("settings.get");
    expect(got.status).toBe(200);
    expect(got.body.email.configured).toBe(false);
    expect(got.body.https.mode).toBe("off");
    expect(got.body.airGap).toBe(false);
    expect(got.body.telemetry).toMatchObject({ enabled: false, sending: false });
    // Only the data folder, which the test itself passes, is set by the deployment.
    // (On Windows the test also gives each server its own proxy port, through the environment.)
    expect(got.body.managed.filter((m) => m.key !== "proxy_socket")).toEqual([
      { key: "data_dir", source: "env" },
    ]);
  });

  it("saves SMTP, keeps the password write-only and redacts it in the audit log", async () => {
    const saved = await owner.tool<Settings>("settings.set", {
      email: {
        host: "smtp.example.org",
        port: 2525,
        security: "starttls",
        username: "mailer",
        password: "hunter2-hunter2",
        from: "TurnPanel <noreply@example.org>",
      },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.email).toMatchObject({ host: "smtp.example.org", passwordSet: true, configured: true });
    expect(JSON.stringify(saved.body)).not.toContain("hunter2");
    const events = await audit("workspace.setting_changed");
    const password = events.find((e) => e.details?.key === "smtp_password");
    expect(password?.details).toMatchObject({ old: null, new: "[redacted]", source: "ui" });
    expect(JSON.stringify(events)).not.toContain("hunter2");
    expect(events.find((e) => e.details?.key === "smtp_host")?.details?.new).toBe("smtp.example.org");
  });

  it("reports the SMTP server's own words when a test send fails", async () => {
    // A server that greets and then says it doesn't do STARTTLS: the reply must reach the admin as it is.
    const smtp = createServer((socket) => {
      socket.write("220 mail.example.org ESMTP ready\r\n");
      socket.on("data", (d) => {
        const line = d.toString();
        if (line.startsWith("EHLO")) socket.write("250-mail.example.org\r\n250 8BITMIME\r\n");
        else if (line.startsWith("QUIT")) socket.end("221 bye\r\n");
        else socket.write("502 5.5.1 not supported here\r\n");
      });
    });
    await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
    stoppers.push(() => new Promise((r) => smtp.close(() => r())));
    const port = (smtp.address() as { port: number }).port;
    await owner.tool("settings.set", {
      email: { host: "127.0.0.1", port, security: "starttls", from: "noreply@example.org" },
    });
    const sent = await owner.tool<{ ok: boolean; reply: string; error: string | null }>(
      "settings.testEmail",
      {
        to: "priya@example.org",
      },
    );
    expect(sent.status).toBe(200);
    expect(sent.body.ok).toBe(false);
    expect(sent.body.reply.length).toBeGreaterThan(0);
    expect(sent.body.error).toContain("didn't accept");
  });

  it("changes telemetry, update policy and the allow lists, and previews what telemetry would send", async () => {
    const saved = await owner.tool<Settings>("settings.set", {
      telemetry: { enabled: true },
      updates: { policy: "window", channel: "beta", window: { startHour: 2, hours: 3 } },
      internalAllow: ["git.example.org", " mirror.example.org "],
      allowedAddresses: ["10.0.0.0/24"],
    });
    expect(saved.body.telemetry.enabled).toBe(true);
    // The (fake) add-on is running and offers telemetry, so events would be delivered through it.
    expect(saved.body.telemetry.sending).toBe(true);
    expect(saved.body.updates).toMatchObject({
      policy: "window",
      channel: "beta",
      window: { startHour: 2, hours: 3 },
    });
    expect(saved.body.internalAllow).toEqual(["git.example.org", "mirror.example.org"]);
    expect(saved.body.allowedAddresses).toEqual(["10.0.0.0/24"]);
    const preview = await owner.tool<{ events: { name: string }[]; neverSent: string[] }>(
      "settings.telemetryPreview",
    );
    expect(preview.body.events.map((e) => e.name)).toContain("workspace.started");
    expect(JSON.stringify(preview.body.events)).not.toContain("example.org");
    expect(preview.body.neverSent.length).toBeGreaterThan(0);
  });

  it("refuses a setting the server's configuration manages", async () => {
    const managed = await startOwnerServer({
      env: { TURNPANEL_UPDATE_POLICY: "manual", TURNPANEL_SMTP_HOST: "smtp.example.org" },
    });
    stoppers.push(() => managed.server.stop());
    const got = await managed.tool<Settings>("settings.get");
    expect(got.body.managed).toEqual(
      expect.arrayContaining([
        { key: "update_policy", source: "env" },
        { key: "smtp_host", source: "env" },
      ]),
    );
    const refused = await managed.tool<{ message: string }>("settings.set", {
      updates: { policy: "notify" },
    });
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain("managed by the server's configuration");
    expect(refused.body.message).toContain("TURNPANEL_UPDATE_POLICY");
    expect((await managed.tool<Settings>("settings.get")).body.updates.policy).toBe("manual");
  });

  it("keeps settings across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-settings-restart-"));
    const secretKey = randomBytes(32);
    const first = await startOwnerServer({ dataDir: dir, secretKey });
    await first.tool("settings.set", { updates: { policy: "manual" }, internalAllow: ["git.example.org"] });
    await first.server.stop();
    const second = await startOwnerServer({ dataDir: dir, secretKey });
    stoppers.push(() => second.server.stop());
    const got = await second.tool<Settings>("settings.get");
    expect(got.body.updates.policy).toBe("manual");
    expect(got.body.internalAllow).toEqual(["git.example.org"]);
  });
});

describe.skipIf(process.platform === "win32")("HTTPS on your own domain with Caddy in front", () => {
  it("gives Caddy the domain saved in Settings again after a restart", async () => {
    // A fake Caddy admin socket that records each configuration it is given. Unix socket paths are short.
    const sockDir = mkdtempSync(join("/tmp", "tpc-"));
    const loads: string[] = [];
    const caddy = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/load") loads.push(Buffer.concat(chunks).toString("utf8"));
        res.end("null");
      });
    });
    await new Promise<void>((r) => caddy.listen(join(sockDir, "admin.sock"), r));
    stoppers.push(() => new Promise<void>((r) => caddy.close(() => r())));
    const env = { TURNPANEL_CADDY_ADMIN: join(sockDir, "admin.sock") };
    const dir = mkdtempSync(join(tmpdir(), "tp-caddy-restart-"));
    const secretKey = randomBytes(32);

    const first = await startOwnerServer({ dataDir: dir, secretKey, env });
    const saved = await first.tool<Settings>("settings.set", {
      https: { mode: "acme", domain: "spaces.example.org" },
    });
    expect(saved.status).toBe(200);
    expect(loads.at(-1)).toContain("spaces.example.org");
    await first.server.stop();

    loads.length = 0;
    const second = await startOwnerServer({ dataDir: dir, secretKey, env });
    stoppers.push(() => second.server.stop());
    await waitFor(() => loads.length > 0);
    expect(loads[0]).toContain("spaces.example.org");
    expect((await second.tool<Settings>("settings.get")).body.https.mode).toBe("acme");
  });
});

describe.skipIf(!opensslAvailable())("HTTPS mode", () => {
  it("switches to an imported certificate without a restart, and refuses a bad one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-tls-switch-"));
    const pem = selfSigned("localhost");
    writeFileSync(join(dir, "cert.pem"), pem.certPem);
    writeFileSync(join(dir, "key.pem"), pem.keyPem, { mode: 0o600 });
    const s = await startOwnerServer({});
    stoppers.push(() => s.server.stop());

    const bad = await s.tool<{ message: string }>("settings.set", {
      https: { mode: "files", certFile: join(dir, "missing.pem"), keyFile: join(dir, "key.pem") },
    });
    expect(bad.status).toBe(409);
    expect(bad.body.message).toContain("Nothing was changed");
    expect((await s.tool<Settings>("settings.get")).body.https.mode).toBe("off");

    const ok = await s.tool<Settings>("settings.set", {
      https: { mode: "files", certFile: join(dir, "cert.pem"), keyFile: join(dir, "key.pem") },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.https.mode).toBe("files");
    // The same port now speaks TLS.
    const { request } = await import("node:https");
    const port = new URL(s.server.url).port;
    const body = await new Promise<string>((resolve, reject) => {
      request(
        { host: "127.0.0.1", port, path: "/api/v1/version", ca: pem.certPem, servername: "localhost" },
        (res) => {
          let text = "";
          res.on("data", (c) => {
            text += c;
          });
          res.on("end", () => resolve(text));
        },
      )
        .on("error", reject)
        .end();
    });
    expect(JSON.parse(body)).toHaveProperty("version");
  });
});

describe("air-gapped mode", () => {
  it("turns on, stops outside calls and forces spaces offline for outside hosts, with a second confirmation to leave", async () => {
    const s = await startOwnerServer({
      server: { outside: { fetch: fakeFetch, imageKeys: trusted, addon: { ...addon, fetch: fakeFetch } } },
    });
    stoppers.push(() => s.server.stop());
    // Before: the base image download is allowed.
    const before = await s.tool<{ state: string }>("baseImage.download", {});
    expect(before.status).toBe(200);

    const on = await s.tool<{ airGap: boolean }>("settings.airGap", { enabled: true });
    expect(on.body.airGap).toBe(true);
    const events = await (async () => {
      const r = await s.tool<{ items: { action: string; details?: Record<string, unknown> }[] }>(
        "audit.query",
        { action: "air_gap.changed" },
      );
      return r.body.items;
    })();
    expect(events[0]?.details).toMatchObject({ enabled: true });

    // After: every tool that needs the outside answers unavailable_in_air_gap, and nothing is sent out.
    const callsBefore = calls.length;
    const refused = await s.tool<{ code: string }>("baseImage.download", {});
    expect(refused.status).toBe(503);
    expect(refused.body.code).toBe("unavailable_in_air_gap");
    expect(
      (await s.tool<{ baseImage: { available: string | null } }>("machine.get")).body.baseImage.available,
    ).toBeNull();
    const tunnel = await s.tool<{ code: string }>("tunnel.enable", {});
    expect(tunnel.body.code).toBe("unavailable_in_air_gap");
    expect((await s.tool<{ code: string }>("account.connect", { action: "start" })).body.code).toBe(
      "unavailable_in_air_gap",
    );
    expect(calls.length).toBe(callsBefore);
    expect((await s.tool<Settings>("settings.get")).body.airGap).toBe(true);

    // Leaving needs the second confirmation.
    const first = await s.tool<{ code: string; message: string; details?: { needsConfirmation?: boolean } }>(
      "settings.airGap",
      { enabled: false },
    );
    expect(first.status).toBe(409);
    expect(first.body.details?.needsConfirmation).toBe(true);
    expect((await s.tool<Settings>("settings.get")).body.airGap).toBe(true);
    const off = await s.tool<{ airGap: boolean }>("settings.airGap", { enabled: false, confirm: true });
    expect(off.body.airGap).toBe(false);
    const changes = await s.tool<{ items: { details?: { enabled?: boolean } }[] }>("audit.query", {
      action: "air_gap.changed",
    });
    expect(changes.body.items.map((e) => e.details?.enabled).sort()).toEqual([false, true]);
  });

  it("is read-only when the server's configuration sets it", async () => {
    const s = await startOwnerServer({ env: { TURNPANEL_AIR_GAP: "on" } });
    stoppers.push(() => s.server.stop());
    expect((await s.tool<Settings>("settings.get")).body.airGap).toBe(true);
    const refused = await s.tool<{ message: string }>("settings.airGap", { enabled: false, confirm: true });
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain("server's configuration");
  });
});

describe("the base image and this machine", () => {
  it("says plainly that a build from source has no address to download from", async () => {
    setReleasesBase(undefined);
    try {
      const refused = await owner.tool<{ code: string; message: string }>("baseImage.download", {});
      expect(refused.status).toBe(503);
      expect(refused.body.code).toBe("unavailable");
      expect(refused.body.message).toContain("build from source");
    } finally {
      setReleasesBase("https://releases.example.org/v2");
    }
  });

  it("describes the machine and downloads the base image with progress, a signature and a hash check", async () => {
    const s = owner;
    const machine = await s.tool<{
      platform: string;
      vms: { available: boolean; reason: string | null; howToFix: string | null };
      memory: { totalMiB: number };
      diskEncryption: { state: string; howToEnable: string };
      baseImage: { current: string | null; available: string | null; downloadUnavailable: string | null };
    }>("machine.get");
    expect(machine.status).toBe(200);
    expect(machine.body.memory.totalMiB).toBeGreaterThan(0);
    // Whether this machine can run VMs depends on the machine; when it can't, the reason says why and how to fix it.
    if (!machine.body.vms.available) {
      expect(machine.body.vms.reason).toBeTruthy();
      expect(machine.body.vms.howToFix).toBeTruthy();
    }
    expect(machine.body.diskEncryption.howToEnable.length).toBeGreaterThan(10);
    // The start-up check reads the signed latest manifest. With no image on the node, a machine that can run VMs
    // downloads it by itself (first run); one that can't leaves it to the person.
    if (!machine.body.vms.available) {
      expect(machine.body.baseImage.current).toBeNull();
      await waitFor(
        async () =>
          (await s.tool<{ baseImage: { available: string | null } }>("machine.get")).body.baseImage
            .available === "base-2026.11.1",
        10_000,
        "the published version",
      );
      expect(
        (await s.tool<{ baseImage: { current: string | null } }>("machine.get")).body.baseImage.current,
      ).toBeNull();
      const started = await s.tool("baseImage.download", {});
      expect(started.status).toBe(200);
    }
    await waitFor(
      async () => {
        const m = await s.tool<{ baseImage: { download: { state: string } } }>("machine.get");
        return m.body.baseImage.download.state === "done";
      },
      10_000,
      "the download",
    );
    const done = await s.tool<{
      baseImage: {
        current: string;
        kept: string[];
        available: string | null;
        download: { receivedBytes: number };
      };
    }>("machine.get");
    // Once the published version is on the node, nothing newer is out.
    expect(done.body.baseImage.available).toBeNull();
    expect(done.body.baseImage.current).toBe("base-2026.11.1");
    expect(done.body.baseImage.kept).toEqual(["base-2026.11.1"]);
    expect(readFileSync(join(s.dataDir, "images", "base-2026.11.1.img")).equals(imageBytes)).toBe(true);
    expect(done.body.baseImage.download.receivedBytes).toBe(imageBytes.length);
    expect((await audit("image.updated")).length).toBeGreaterThan(0);
  });
});

describe("the tunnel", () => {
  it("gets the licence through the add-on, starts the tunnel on the front door and reports its status", async () => {
    const s = owner;
    interface Tunnel {
      enabled: boolean;
      available: boolean;
      installed: boolean;
      frontDoor: boolean;
      state: string;
      address: string | null;
      version: string | null;
    }
    // Not connected to an account: unavailable, with the reason.
    const off = await s.tool<Tunnel & { reason: string }>("tunnel.status");
    expect(off.body).toMatchObject({ enabled: false, available: false, state: "off" });
    expect(off.body.reason).toContain("account");
    // Without a domain or the tunnel, people reach the workspace at the local address.
    const local = await s.tool<{ url: string; source: string }>("reaching.address");
    expect(local.body).toMatchObject({
      url: s.server.url,
      source: "local",
      options: [{ url: s.server.url, source: "local" }],
    });
    const refused = await s.tool<{ message: string }>("tunnel.enable");
    expect(refused.status).toBe(409);

    // Connect an account on the Pro plan through the device flow.
    const started = await s.tool<{ attemptId: string }>("account.connect", { action: "start" });
    const connected = await s.tool<{ status: string }>("account.connect", {
      action: "poll",
      attemptId: started.body.attemptId,
    });
    expect(connected.body.status).toBe("connected");

    const on = await s.tool<Tunnel>("tunnel.enable");
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ enabled: true, installed: true, frontDoor: true, version: "1.0.0" });
    // The add-on was downloaded and checked once, at start; there is no separate tunnel binary.
    const binary = join(
      s.dataDir,
      "node",
      "addon",
      `turnpanel-addon-1.0.0${process.platform === "win32" ? ".exe" : ""}`,
    );
    expect(readFileSync(binary).equals(addonBytes)).toBe(true);
    const fake = addonProcesses.started.find((p) => p.args.join(" ").includes(s.dataDir))?.fake;
    expect(fake?.calls("/v1/tunnel/licence")[0]?.account).toBe("acct-token-example-1");
    expect(fake?.calls("/v1/tunnel/start")[0]?.body).toMatchObject({ licence: "lic-example-123" });

    await waitFor(
      async () => (await s.tool<Tunnel>("tunnel.status")).body.state === "connected",
      15_000,
      "the tunnel to connect",
    );
    const status = await s.tool<Tunnel>("tunnel.status");
    expect(status.body.address).toBe("sam-studio.tunnel.example.org");

    // Every address the system hands out is now the tunnel's.
    const tunnelUrl = "https://sam-studio.tunnel.example.org";
    expect((await s.tool("reaching.address")).body).toMatchObject({ url: tunnelUrl, source: "tunnel" });

    const hostname = "portal.example.org";
    const customUrl = `https://${hostname}`;
    await s.tool("tunnel.domains.add", { hostname });
    const domain = fake?.state.domains.find((item) => item.hostname === hostname);
    if (!domain) throw new Error("The fake add-on did not add the custom domain");
    domain.state = "active";
    await s.tool("tunnel.domains.list");
    expect((await s.tool("reaching.address")).body).toMatchObject({
      url: customUrl,
      options: [{ url: customUrl }, { url: tunnelUrl }],
    });
    expect((await s.tool("reaching.setAddress", { url: tunnelUrl })).body).toMatchObject({ url: tunnelUrl });
    expect((await s.tool("reaching.address")).body).toMatchObject({ url: tunnelUrl });
    expect((await s.tool("reaching.setAddress", { url: customUrl })).body).toMatchObject({ url: customUrl });
    expect((await s.tool("tunnel.domains.remove", { hostname })).status).toBe(200);
    expect((await s.tool("reaching.address")).body).toMatchObject({
      url: tunnelUrl,
      options: [{ url: tunnelUrl }],
    });
    expect((await s.tool("reaching.setAddress", { url: customUrl })).status).toBe(400);
    const invite = await s.tool<{ link: string }>("people.invite", {
      email: "priya@example.org",
      role: "member",
    });
    expect(invite.body.link).toMatch(new RegExp(`^${tunnelUrl}/invite/`));
    if (process.platform !== "win32") {
      const reset = await hostCommand(s.dataDir, "users reset", ["sam@example.org"]);
      expect(reset.out, reset.err).toContain(`${tunnelUrl}/password-link?token=`);
      expect((await hostCommand(s.dataDir, "status")).out).toContain(`Front door: ${tunnelUrl}`);
    }
    expect((await audit("tunnel.connected")).length).toBe(1);

    const stopped = await s.tool<Tunnel>("tunnel.disable");
    expect(stopped.body).toMatchObject({ enabled: false, state: "off" });
    expect((await audit("tunnel.disconnected")).length).toBe(1);
  });
});
