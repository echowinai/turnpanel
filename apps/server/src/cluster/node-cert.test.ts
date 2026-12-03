import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadOrCreateNodeIdentity } from "../nodes/node-identity.js";
import { keyFingerprint, loadOrCreateNodeCertificate, publicKeyOfCertificate } from "./node-cert.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("node certificate", () => {
  it("wraps the node key, is written beside it, and is the same on every start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-cert-"));
    dirs.push(dir);
    const node = loadOrCreateNodeIdentity(dir, "studio");
    const first = await loadOrCreateNodeCertificate(dir, node);
    expect(publicKeyOfCertificate(first.certPem)).toBe(node.publicKeyText);
    expect(readFileSync(join(dir, "node", "node.crt"), "utf8")).toBe(first.certPem);
    const again = await loadOrCreateNodeCertificate(dir, node);
    expect(again.certPem).toBe(first.certPem);
    expect(keyFingerprint(node.publicKeyText)).toMatch(/^[0-9a-f]{64}$/);
  });
});
