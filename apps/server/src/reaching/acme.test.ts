import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directory } from "acme-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AcmeClientLike, type AcmeProvider, createAcmeProvider } from "./acme.js";
import { createCloudflareDns, type DnsProvider } from "./dns-cloudflare.js";
import { opensslAvailable, signCsr } from "./test-certificates.js";
import { testConfig } from "./test-config.js";

const domain = "turnpanel.example.org";
const DAY = 86_400_000;
const env = {
  TURNPANEL_HTTPS_MODE: "acme",
  TURNPANEL_PUBLIC_URL: `https://${domain}`,
  TURNPANEL_HTTPS_ACME_EMAIL: "sam@example.org",
};

/** Plays the CA: asks for the challenge, checks it can be answered, then signs the CSR. */
function fakeClient(
  log: string[],
  opts: { fail?: () => boolean; onChallenge?: (token: string) => void } = {},
): AcmeClientLike {
  return {
    async auto(o) {
      if (opts.fail?.()) throw new Error("the CA said no");
      const authz = { identifier: { value: domain } };
      const type = o.challengePriority[0] as string;
      const challenge = { type, token: "tok123" };
      log.push(`create ${type}`);
      await o.challengeCreateFn(authz, challenge, "tok123.thumb");
      opts.onChallenge?.("tok123");
      await o.challengeRemoveFn(authz, challenge, "tok123.thumb");
      log.push("remove");
      return signCsr(o.csr, domain, 90);
    },
  };
}

describe.skipIf(!opensslAvailable())("acme provider", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tp-acme-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function make(extra: Partial<Parameters<typeof createAcmeProvider>[0]> = {}) {
    const timers: { ms: number; fn: () => void }[] = [];
    const log: string[] = [];
    const directories: string[] = [];
    const answers: (string | undefined)[] = [];
    const provider: AcmeProvider = createAcmeProvider({
      config: testConfig(env),
      dataDir: dir,
      staging: true,
      schedule: (fn, ms) => {
        const t = { fn, ms };
        timers.push(t);
        return () => void timers.splice(timers.indexOf(t), 1);
      },
      createClient: (a) => {
        directories.push(a.directoryUrl);
        // The CA fetches the token from the listener while the order is open.
        return fakeClient(log, {
          onChallenge: (t) => answers.push(provider.challengeHandler(`/.well-known/acme-challenge/${t}`)),
        });
      },
      ...extra,
    });
    return { provider, timers, log, directories, answers };
  }

  it("answers the HTTP-01 challenge, stores the certificate and plans renewal 30 days before expiry", async () => {
    const { provider, timers, log, answers, directories } = make();
    await provider.start();

    expect(log).toEqual(["create http-01", "remove"]);
    expect(answers).toEqual(["tok123.thumb"]);
    // Once the order is done the token is no longer served.
    expect(provider.challengeHandler("/.well-known/acme-challenge/tok123")).toBeUndefined();
    expect(provider.challengeHandler("/elsewhere")).toBeUndefined();
    expect(provider.secureContext()).toBeDefined();
    expect(directories).toEqual([directory.letsencrypt.staging]);

    const status = provider.status();
    expect(status.domain).toBe(domain);
    const notAfter = status.notAfter?.getTime() ?? 0;
    expect(status.renewsAt?.getTime()).toBe(notAfter - 30 * DAY);
    expect(timers.at(-1)?.ms).toBeGreaterThan(55 * DAY);

    if (process.platform !== "win32") {
      expect((await stat(join(dir, "node", "tls", `${domain}.key`))).mode & 0o777).toBe(0o600);
      expect((await stat(join(dir, "node", "tls", "acme-account.key"))).mode & 0o777).toBe(0o600);
    }
    expect(await readFile(join(dir, "node", "tls", `${domain}.crt`), "utf8")).toContain("BEGIN CERTIFICATE");
  });

  it("reuses a stored certificate instead of ordering again", async () => {
    const first = make();
    await first.provider.start();
    first.provider.stop();
    const second = make({
      createClient: () => ({ auto: async () => Promise.reject(new Error("should not order")) }),
    });
    await second.provider.start();
    expect(second.provider.status().lastError).toBeUndefined();
    expect(second.provider.secureContext()).toBeDefined();
  });

  it("records a failure, reports it, and retries with growing delays", async () => {
    const failures: string[] = [];
    const now = new Date();
    let n = 0;
    const { provider, timers } = make({
      onFailure: (e) => failures.push(e.message),
      now: () => now,
      retryBaseMs: 1000,
      createClient: () => fakeClient([], { fail: () => ++n <= 2 }),
    });
    await provider.start();
    expect(provider.secureContext()).toBeUndefined();
    expect(provider.status().lastError).toMatch(/the CA said no/);
    expect(failures).toHaveLength(1);
    expect(timers.at(-1)?.ms).toBe(1000);

    // One attempt at a time: firing the retry timer and renewNow() together would race for the CA's answers.
    await provider.renewNow();
    expect(failures).toHaveLength(2);
    expect(timers.at(-1)?.ms).toBe(2000);

    await provider.renewNow();
    expect(provider.status().lastError).toBeUndefined();
    expect(provider.secureContext()).toBeDefined();
  });

  it("proves ownership through the DNS provider when one is given", async () => {
    const calls: string[] = [];
    const dns: DnsProvider = {
      setTxt: async (name, value) => void calls.push(`set ${name} ${value}`),
      removeTxt: async (name, value) => void calls.push(`remove ${name} ${value}`),
    };
    const log: string[] = [];
    const { provider } = make({ dnsProvider: dns, createClient: () => fakeClient(log) });
    await provider.start();
    expect(log[0]).toBe("create dns-01");
    expect(calls).toEqual([
      `set _acme-challenge.${domain} tok123.thumb`,
      `remove _acme-challenge.${domain} tok123.thumb`,
    ]);
  });

  it("refuses when the server is air-gapped, without calling the CA", async () => {
    let created = false;
    const { provider } = make({
      config: testConfig({ ...env, TURNPANEL_AIR_GAP: "on" }),
      createClient: () => {
        created = true;
        return fakeClient([]);
      },
    });
    await expect(provider.start()).rejects.toThrow(/air-gapped/);
    expect(created).toBe(false);
  });

  it("needs a domain name in the public URL", async () => {
    const { provider } = make({
      config: testConfig({ ...env, TURNPANEL_PUBLIC_URL: "http://192.168.1.5:7337" }),
    });
    await expect(provider.start()).rejects.toThrow(/domain name/);
    const none = make({ config: testConfig({ TURNPANEL_HTTPS_MODE: "acme" }) });
    await expect(none.provider.start()).rejects.toThrow(/public URL/);
  });
});

describe("cloudflare DNS provider", () => {
  const reply = (result: unknown) => new Response(JSON.stringify({ success: true, result }));

  it("finds the zone, adds the record and removes it", async () => {
    const seen: string[] = [];
    const fetcher: typeof fetch = async (url, init) => {
      const method = init?.method ?? "GET";
      seen.push(`${method} ${String(url).replace(/^https:\/\/[^/]+/, "")}`);
      const zoneName = new URL(String(url)).searchParams.get("name");
      if (String(url).includes("/zones?name="))
        return reply(zoneName === "example.org" ? [{ id: "z1" }] : []);
      if (method === "GET") return reply([{ id: "r1" }]);
      return reply({});
    };
    const dns = createCloudflareDns({ config: testConfig({}), apiToken: "token-1", fetch: fetcher });
    await dns.setTxt("_acme-challenge.turnpanel.example.org", "v");
    await dns.removeTxt("_acme-challenge.turnpanel.example.org", "v");
    expect(seen).toContain("POST /client/v4/zones/z1/dns_records");
    expect(seen).toContain("DELETE /client/v4/zones/z1/dns_records/r1");
  });

  it("makes no call when air-gapped", async () => {
    let called = false;
    const dns = createCloudflareDns({
      config: testConfig({ TURNPANEL_AIR_GAP: "on" }),
      apiToken: "t",
      fetch: async () => {
        called = true;
        return reply([]);
      },
    });
    await expect(dns.setTxt("_acme-challenge.turnpanel.example.org", "v")).rejects.toThrow(/air-gapped/);
    expect(called).toBe(false);
  });
});
