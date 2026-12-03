import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyChanges, dependencyLoop, expandEnv, parseDefinition } from "./definition.js";
import { ServiceLogs } from "./logs.js";

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "tp-service-logs-"));
  dirs.push(d);
  return d;
};

describe("service logs", () => {
  it("joins pieces into lines per stream and ends the last one when the process exits", () => {
    const logs = new ServiceLogs(tempDir());
    const keep = { maxKiB: 64, files: 2 };
    expect(logs.write("svc_a", "stdout", "hel", keep)).toEqual([]);
    logs.write("svc_a", "stderr", "oops\n", keep);
    expect(logs.write("svc_a", "stdout", "lo\nwor", keep).map((l) => l.text)).toEqual(["hello"]);
    expect(logs.write("svc_a", "stdout", "ld", keep, true).map((l) => l.text)).toEqual(["world"]);
    expect(logs.tail("svc_a", 10).lines.map((l) => `${l.stream}:${l.text}`)).toEqual([
      "stderr:oops",
      "stdout:hello",
      "stdout:world",
    ]);
    expect(logs.tail("svc_a", 10, "wor").lines.map((l) => l.text)).toEqual(["world"]);
  });

  it("hides what the redactor says, line by line", () => {
    const logs = new ServiceLogs(tempDir());
    const lines = logs.write(
      "svc_a",
      "stdout",
      "token=abc123secret\n",
      { maxKiB: 64, files: 1 },
      false,
      (t) => t.replace("abc123secret", "[hidden]"),
    );
    expect(lines[0]?.text).toBe("token=[hidden]");
  });

  it("keeps its files to their size and count, reading back across them", () => {
    const dir = tempDir();
    const logs = new ServiceLogs(dir);
    const keep = { maxKiB: 16, files: 3 };
    const line = "x".repeat(1000);
    for (let i = 0; i < 100; i++) logs.write("svc_a", "stdout", `${i} ${line}\n`, keep);
    expect(existsSync(join(dir, "svc_a.log.2"))).toBe(true);
    expect(existsSync(join(dir, "svc_a.log.3"))).toBe(false);
    const { lines, truncated } = logs.tail("svc_a", 1000);
    expect(lines.at(-1)?.text.startsWith("99 ")).toBe(true);
    // Three files of about 16 KiB keep about the last 50 lines, in order.
    expect(lines.length).toBeGreaterThan(30);
    expect(lines.length).toBeLessThan(60);
    const numbers = lines.map((l) => Number(l.text.split(" ")[0]));
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
    expect(truncated).toBe(false);
    expect(logs.tail("svc_a", 5)).toMatchObject({ truncated: true });
    logs.remove("svc_a");
    expect(logs.tail("svc_a", 5).lines).toEqual([]);
  });
});

describe("service definitions", () => {
  const base = parseDefinition({
    name: "web",
    command: "serve",
    healthCheck: { type: "http", url: "http://127.0.0.1:3000/" },
    limits: { memoryMiB: 256, nice: 4 },
  });

  it("merges the nested settings key by key, and null takes a key out", () => {
    const next = applyChanges(base, { restart: { maxRetries: 1 }, limits: { memoryMiB: null } });
    expect(next.restart).toMatchObject({ policy: "on_failure", maxRetries: 1 });
    expect(next.limits).toEqual({ nice: 4 });
    expect(applyChanges(base, { healthCheck: null }).healthCheck).toBeUndefined();
    // Another kind of check drops the old one's target.
    expect(applyChanges(base, { healthCheck: { type: "tcp", port: 3000 } }).healthCheck).toMatchObject({
      type: "tcp",
      port: 3000,
    });
    expect(() => applyChanges(base, { healthCheck: { type: "tcp" } })).toThrow(/needs port/);
  });

  it("fills in the space's variables and refuses ones it doesn't have", () => {
    const at = (n: string) => `$${"{"}${n}}`;
    expect(expandEnv({ A: `x-${at("TOKEN")}`, B: `$${at("LIT")}` }, { TOKEN: "t0k" })).toEqual({
      A: "x-t0k",
      B: at("LIT"),
    });
    expect(() => expandEnv({ A: at("MISSING") }, {})).toThrow(/MISSING/);
  });

  it("finds dependency loops", () => {
    const others = new Map([
      ["api", ["db"]],
      ["db", []],
    ]);
    expect(dependencyLoop("web", ["api"], others)).toBeUndefined();
    expect(dependencyLoop("db", ["web"], new Map([...others, ["web", ["api"]]]))).toEqual([
      "db",
      "web",
      "api",
      "db",
    ]);
  });
});
