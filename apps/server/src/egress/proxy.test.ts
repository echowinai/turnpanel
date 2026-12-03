import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import type { NetworkPolicy } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProxyBinding } from "../secrets/delivery.js";
import { MemoryAudit } from "../testing/fakes.js";
import { SpaceCa } from "./ca.js";
import type { Clock } from "./log.js";
import { EgressProxy } from "./proxy.js";

const SPACE = "spc_test";
const PH_A = `tp_ph_${"a".repeat(40)}`;
const PH_B = `tp_ph_${"b".repeat(40)}`;

const binding = (over: Partial<ProxyBinding>): ProxyBinding => ({
  secretId: "sec_a",
  name: "OPENAI_API_KEY",
  hosts: ["api.example.org"],
  placeholder: PH_A,
  value: "real-secret-value",
  ...over,
});

class FakeClock implements Clock {
  t = Date.now(); // certificates are checked against the real time too
  tick: (() => void) | undefined;
  now = () => this.t;
  every(_ms: number, fn: () => void) {
    this.tick = fn;
    return () => {
      this.tick = undefined;
    };
  }
}

/** The "real host": an HTTPS server that answers with the headers it received. */
async function realHost(dir: string, host: string) {
  const ca = await SpaceCa.open(join(dir, "upstream-ca"), "upstream");
  const server = https.createServer(
    { SNICallback: (_n, cb) => ca.leaf(host).then((c) => cb(null, c)) },
    (req, res) => {
      const body = JSON.stringify({ headers: req.headers, url: req.url });
      res
        .writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) })
        .end(body);
    },
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: (server.address() as { port: number }).port, caPem: ca.certificatePem };
}

function connections(event: { details?: Record<string, unknown> } | undefined) {
  return (event?.details?.connections ?? []) as {
    host: string;
    outcome: string;
    reason?: string;
    bytesIn: number;
    bytesOut: number;
  }[];
}

function readUntil(socket: Socket, marker: string): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    const onData = (d: Buffer) => {
      text += d.toString("latin1");
      if (text.includes(marker)) {
        socket.off("data", onData);
        resolve(text);
      }
    };
    socket.on("data", onData);
    socket.once("close", () => resolve(text));
  });
}

async function connectVia(proxyPort: number, target: string): Promise<{ socket: Socket; status: string }> {
  const socket = connect(proxyPort, "127.0.0.1");
  await new Promise((r) => socket.once("connect", r));
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  const head = await readUntil(socket, "\r\n\r\n");
  return { socket, status: head.split("\r\n")[0] as string };
}

/** Speaks HTTPS to `host` through an established CONNECT tunnel, trusting `caPem`. */
async function httpsGet(socket: Socket, host: string, caPem: string, headers: Record<string, string> = {}) {
  const secure = tls.connect({ socket, servername: host, ca: caPem });
  await new Promise((resolve, reject) => {
    secure.once("secureConnect", resolve);
    secure.once("error", reject);
  });
  const lines = Object.entries(headers).map(([k, v]) => `${k}: ${v}`);
  secure.write(
    `GET /v1/models HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n${lines.join("\r\n")}\r\n\r\n`,
  );
  const raw = await readUntil(secure as unknown as Socket, "\r\n\r\n");
  // The body follows the head; wait for the connection to end.
  const text = await new Promise<string>((resolve) => {
    let all = raw;
    secure.on("data", (d: Buffer) => {
      all += d.toString();
    });
    secure.once("close", () => resolve(all));
    secure.once("end", () => resolve(all));
  });
  const status = Number(/^HTTP\/1\.1 (\d+)/.exec(raw)?.[1]);
  const body = text.slice(text.indexOf("\r\n\r\n") + 4);
  return { status, body };
}

describe("EgressProxy", () => {
  let dir: string;
  let audit: MemoryAudit;
  let clock: FakeClock;
  let proxy: EgressProxy;
  let policy: NetworkPolicy;
  let airGapped: boolean;
  let upstream: Awaited<ReturnType<typeof realHost>>;
  let resolved: Record<string, string[]>;
  let internalAllow: string[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tp-egress-"));
    audit = new MemoryAudit();
    clock = new FakeClock();
    airGapped = false;
    internalAllow = [];
    resolved = { "api.example.org": ["127.0.0.1"], "other.example.org": ["127.0.0.1"] };
    upstream = await realHost(dir, "api.example.org");
    policy = { mode: "open", extraPorts: [String(upstream.port)] };
    proxy = new EgressProxy({
      dataDir: dir,
      policy: () => policy,
      airGapped: () => airGapped,
      internalAllow: () => internalAllow,
      // The test hosts live on loopback, which an admin has to allow on purpose.
      allowedAddresses: () => ["127.0.0.1"],
      audit,
      clock,
      resolve: async (h) => {
        const a = resolved[h];
        if (!a) throw new Error("no such host");
        return a;
      },
      upstreamTls: { ca: upstream.caPem },
    });
    await proxy.start();
    await proxy.ensureSpace(SPACE);
  });

  afterEach(async () => {
    await proxy.stop();
    await new Promise((r) => upstream.server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  const port = () => proxy.portFor(SPACE) as number;
  const target = (host = "api.example.org") => `${host}:${upstream.port}`;

  it("gives each space its own listening port", async () => {
    const other = await proxy.ensureSpace("spc_other");
    expect(other).not.toBe(port());
    expect(proxy.portFor("spc_unknown")).toBeUndefined();
  });

  it("keeps a space's port across a restart", async () => {
    const first = port();
    await proxy.stop();
    await proxy.ensureSpace(SPACE);
    expect(proxy.portFor(SPACE)).toBe(first);
  });

  // Windows has no POSIX modes, so there is no 0600 to check there.
  it.skipIf(process.platform === "win32")(
    "keeps the CA key on the host with mode 0600 and shares only the certificate",
    async () => {
      const pem = await proxy.caCertificate(SPACE);
      expect(pem).toContain("BEGIN CERTIFICATE");
      expect(pem).not.toContain("PRIVATE KEY");
      const keyPath = join(dir, "spaces", SPACE, "ca", "ca.key");
      expect(statSync(keyPath).mode & 0o777).toBe(0o600);
      expect(readFileSync(keyPath, "utf8")).toContain("PRIVATE KEY");
    },
  );

  it("tunnels TLS to an unbound host without decrypting it", async () => {
    const { socket, status } = await connectVia(port(), target());
    expect(status).toContain("200");
    // The real host's own CA verifies, so the proxy did not substitute a certificate.
    const res = await httpsGet(socket, "api.example.org", upstream.caPem);
    expect(res.status).toBe(200);
  });

  it("applies a header template on a bound host and replaces what the program sent", async () => {
    proxy.setBindings(SPACE, "job_1", [
      binding({ placeholder: PH_A, header: { name: "Authorization", template: "Bearer {value}" } }),
    ]);
    const { socket } = await connectVia(port(), target());
    const res = await httpsGet(socket, "api.example.org", await proxy.caCertificate(SPACE), {
      Authorization: "Bearer what-the-program-sent",
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).headers.authorization).toBe("Bearer real-secret-value");
  });

  it("replaces a placeholder with the value on the bound host", async () => {
    proxy.setBindings(SPACE, "job_1", [binding({})]);
    const { socket } = await connectVia(port(), target());
    const res = await httpsGet(socket, "api.example.org", await proxy.caCertificate(SPACE), {
      Authorization: `Bearer ${PH_A}`,
    });
    expect(JSON.parse(res.body).headers.authorization).toBe("Bearer real-secret-value");
    expect(audit.actions()).not.toContain("secret.placeholder_blocked");
  });

  it("blocks and audits a placeholder sent to a host the secret is not bound to", async () => {
    // Bound hosts mean the proxy reads the request; a second secret bound elsewhere must not be accepted here.
    proxy.setBindings(SPACE, "job_1", [
      binding({}),
      binding({
        secretId: "sec_b",
        name: "OTHER_KEY",
        hosts: ["other.example.org"],
        placeholder: PH_B,
        value: "other-value",
      }),
    ]);
    const { socket } = await connectVia(port(), target());
    const res = await httpsGet(socket, "api.example.org", await proxy.caCertificate(SPACE), {
      "x-api-key": PH_B,
    });
    expect(res.status).toBe(403);
    expect(res.body).not.toContain("other-value");
    const blocked = audit.events.find((e) => e.action === "secret.placeholder_blocked");
    expect(blocked?.target).toMatchObject({ id: "sec_b", name: "OTHER_KEY", space: SPACE });
    expect(blocked?.details).toEqual({ host: "api.example.org" });
    expect(JSON.stringify(audit.events)).not.toContain("other-value");
  });

  it("blocks a placeholder sent in plain HTTP, where it would only leak", async () => {
    proxy.setBindings(SPACE, "job_1", [binding({})]);
    const socket = connect(port(), "127.0.0.1");
    socket.write(
      `GET http://other.example.org:${upstream.port}/ HTTP/1.1\r\nHost: other.example.org\r\nx-api-key: ${PH_A}\r\n\r\n`,
    );
    const text = await readUntil(socket, "blocked");
    expect(text).toContain("403");
    expect(audit.actions()).toContain("secret.placeholder_blocked");
  });

  it("stops replacing once the job's bindings are cleared", async () => {
    proxy.setBindings(SPACE, "job_1", [binding({})]);
    proxy.clearBindings("job_1");
    const { socket } = await connectVia(port(), target());
    // The host is no longer bound, so the tunnel is not decrypted and the real host's certificate is presented.
    const res = await httpsGet(socket, "api.example.org", upstream.caPem, {
      Authorization: `Bearer ${PH_A}`,
    });
    expect(JSON.parse(res.body).headers.authorization).toBe(`Bearer ${PH_A}`);
  });

  it("answers CONNECT to a refused host with 403 and a reason", async () => {
    policy = { mode: "allow_list", hosts: ["only.example.org"], extraPorts: [String(upstream.port)] };
    const { status } = await connectVia(port(), target());
    expect(status).toContain("403");
  });

  it("serves an explicit HTTP proxy request", async () => {
    const plain = http.createServer((_q, res) => res.end("plain ok"));
    await new Promise<void>((r) => plain.listen(0, "127.0.0.1", r));
    const p = (plain.address() as { port: number }).port;
    policy = { mode: "open", extraPorts: [String(p)] };
    const socket = connect(port(), "127.0.0.1");
    socket.write(`GET http://127.0.0.1:${p}/ HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nConnection: close\r\n\r\n`);
    const text = await new Promise<string>((resolve) => {
      let all = "";
      socket.on("data", (d) => {
        all += d.toString();
      });
      socket.once("close", () => resolve(all));
    });
    expect(text).toContain("plain ok");
    await new Promise((r) => plain.close(r));
  });

  describe("destination addresses", () => {
    const refusals: [string, string][] = [
      ["10.1.2.3", "RFC 1918"],
      ["172.16.0.9", "RFC 1918"],
      ["192.168.1.1", "RFC 1918"],
      ["127.0.0.2", "loopback"],
      ["169.254.169.254", "metadata"],
      ["100.64.0.1", "carrier-grade NAT"],
      ["::1", "IPv6 loopback"],
      ["fd00::1", "IPv6 unique local"],
    ];

    it.each(refusals)("refuses a name that resolves to %s (%s)", async (address) => {
      resolved["sneaky.example.org"] = [address];
      const { status } = await connectVia(port(), `sneaky.example.org:${upstream.port}`);
      expect(status).toContain("403");
      await new Promise((r) => setTimeout(r, 50));
      clock.tick?.();
      const record = connections(audit.events.at(-1))[0];
      expect(record?.reason).toBe("private_address");
    });

    it("refuses when any one of several addresses is private", async () => {
      resolved["mixed.example.org"] = ["93.184.216.34", "10.0.0.5"];
      const { status } = await connectVia(port(), `mixed.example.org:${upstream.port}`);
      expect(status).toContain("403");
    });

    it("refuses an address typed in directly", async () => {
      const { status } = await connectVia(port(), `10.0.0.5:${upstream.port}`);
      expect(status).toContain("403");
    });
  });

  it("lets an admin allow a private range, and only then", async () => {
    resolved["git.example.org"] = ["127.0.0.1"];
    const make = (allowed: string[]) =>
      new EgressProxy({
        dataDir: dir,
        policy: () => policy,
        airGapped: () => false,
        allowedAddresses: () => allowed,
        audit,
        clock,
        resolve: async (h) => resolved[h] ?? [],
      });
    await proxy.stop();
    const closed = make([]);
    await closed.ensureSpace(SPACE);
    expect(
      (await connectVia(closed.portFor(SPACE) as number, `git.example.org:${upstream.port}`)).status,
    ).toContain("403");
    await closed.stop();
    const open = make(["127.0.0.0/8"]);
    await open.ensureSpace(SPACE);
    expect(
      (await connectVia(open.portFor(SPACE) as number, `git.example.org:${upstream.port}`)).status,
    ).toContain("200");
    await open.stop();
  });

  it("forces offline in air-gapped mode, except the admin's internal hosts", async () => {
    airGapped = true;
    internalAllow = ["api.example.org"];
    expect((await connectVia(port(), target("other.example.org"))).status).toContain("403");
    expect((await connectVia(port(), target("api.example.org"))).status).toContain("200");
  });

  it("batches connections into one egress.connection event every 10 seconds per space", async () => {
    policy = { mode: "offline" };
    await connectVia(port(), target());
    await connectVia(port(), target("other.example.org"));
    expect(audit.actions()).not.toContain("egress.connection");
    // Connections are logged when they close.
    await new Promise((r) => setTimeout(r, 50));
    clock.tick?.();
    const events = audit.events.filter((e) => e.action === "egress.connection");
    expect(events).toHaveLength(1);
    expect(events[0]?.context).toEqual({ space: SPACE });
    expect(events[0]?.details).toMatchObject({ count: 2, blocked: 2 });
    const first = connections(events[0])[0];
    expect(first).toMatchObject({
      host: "api.example.org",
      port: upstream.port,
      outcome: "blocked",
      reason: "policy_offline",
    });
    clock.tick?.();
    expect(audit.events.filter((e) => e.action === "egress.connection")).toHaveLength(1);
  });

  it("records bytes in both directions for an allowed connection", async () => {
    const { socket } = await connectVia(port(), target());
    await httpsGet(socket, "api.example.org", upstream.caPem);
    await new Promise((r) => setTimeout(r, 50));
    clock.tick?.();
    const conn = connections(audit.events.at(-1))[0];
    expect(conn?.outcome).toBe("allowed");
    expect(conn?.bytesIn).toBeGreaterThan(0);
    expect(conn?.bytesOut).toBeGreaterThan(0);
  });
});
