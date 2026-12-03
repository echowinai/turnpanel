import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFilesProvider } from "./files.js";
import { opensslAvailable, selfSigned } from "./test-certificates.js";
import { testConfig } from "./test-config.js";
import { createTlsProvider, PLAIN_HTTP_NOTES } from "./tls.js";

const domain = "turnpanel.example.org";

describe.skipIf(!opensslAvailable())("files mode", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tp-files-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const paths = () => ({ certFile: join(dir, "c.pem"), keyFile: join(dir, "k.pem") });

  it("loads a matching chain and key", async () => {
    const pem = selfSigned(domain);
    await writeFile(paths().certFile, pem.certPem);
    await writeFile(paths().keyFile, pem.keyPem);
    const p = createFilesProvider(paths());
    await p.start();
    expect(p.secureContext()).toBeDefined();
    expect(p.status()).toMatchObject({ mode: "files", domain });
    expect(p.status().notAfter).toBeInstanceOf(Date);
    p.stop();
  });

  it("rejects a key that does not belong to the certificate", async () => {
    await writeFile(paths().certFile, selfSigned(domain).certPem);
    await writeFile(paths().keyFile, selfSigned(domain).keyPem);
    await expect(createFilesProvider(paths()).start()).rejects.toThrow(/does not belong/);
  });

  it("rejects an expired certificate", async () => {
    const pem = selfSigned(domain, 1);
    await writeFile(paths().certFile, pem.certPem);
    await writeFile(paths().keyFile, pem.keyPem);
    const later = () => new Date(Date.now() + 3 * 86_400_000);
    await expect(createFilesProvider({ ...paths(), now: later }).start()).rejects.toThrow(/expired/);
  });

  it("reloads when the files change and keeps the old one if the new pair is bad", async () => {
    const first = selfSigned(domain, 30);
    await writeFile(paths().certFile, first.certPem);
    await writeFile(paths().keyFile, first.keyPem);
    const failures: string[] = [];
    const p = createFilesProvider({ ...paths(), debounceMs: 20, onFailure: (e) => failures.push(e.message) });
    await p.start();
    const before = p.status().notAfter?.getTime();

    const changed = new Promise<void>((resolve) => p.onChange(resolve));
    const second = selfSigned(domain, 60);
    await writeFile(paths().keyFile, second.keyPem);
    await writeFile(paths().certFile, second.certPem);
    await changed;
    expect(p.status().notAfter?.getTime()).toBeGreaterThan(before ?? 0);

    const good = p.status().notAfter?.getTime();
    await writeFile(paths().keyFile, selfSigned(domain).keyPem);
    await new Promise((r) => setTimeout(r, 300));
    expect(p.status().lastError).toMatch(/does not belong/);
    expect(p.status().notAfter?.getTime()).toBe(good);
    expect(failures.length).toBeGreaterThan(0);
    p.stop();
  });
});

describe("off mode and the factory", () => {
  it("serves no context and states the costs of plain HTTP", () => {
    const p = createTlsProvider({ config: testConfig({}), dataDir: "/unused" });
    expect(p.mode).toBe("off");
    expect(p.secureContext()).toBeUndefined();
    expect(p.status().notes).toEqual([...PLAIN_HTTP_NOTES]);
    expect(p.status().notes?.join(" ")).toMatch(/passkeys/i);
  });

  it("chooses the provider from httpsMode", () => {
    const mode = (m: string) =>
      createTlsProvider({ config: testConfig({ TURNPANEL_HTTPS_MODE: m }), dataDir: "/unused" }).mode;
    expect(mode("files")).toBe("files");
    expect(mode("tailscale")).toBe("tailscale");
    expect(mode("acme")).toBe("acme");
  });
});
