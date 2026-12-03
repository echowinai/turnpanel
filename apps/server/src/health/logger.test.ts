import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRedactor } from "../secrets/redact.js";
import { createLogger, logComponents, readLogs, scrubKnownShapes } from "./logger.js";

let dir: string;
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));
const fresh = () => {
  dir = mkdtempSync(join(tmpdir(), "tp-logs-"));
  return join(dir, "node", "logs");
};

let tick = 0;
const clock = () => new Date(Date.UTC(2026, 5, 1, 12, 0, tick++));

describe("the logger", () => {
  it("writes structured JSON lines per component, with space and job ids", () => {
    const logs = fresh();
    const log = createLogger({ dir: logs, level: "info", clock });
    log.info("Server started", { port: 7337 });
    log.child("engine").warn("Model didn't load", { space: "spc_alpha", job: "job_1" });
    const server = readFileSync(join(logs, "server.log"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(server[0]).toMatchObject({
      level: "info",
      component: "server",
      message: "Server started",
      data: { port: 7337 },
    });
    expect(JSON.parse(readFileSync(join(logs, "engine.log"), "utf8"))).toMatchObject({
      level: "warn",
      space: "spc_alpha",
      job: "job_1",
    });
    expect(logComponents(logs)).toEqual(["engine", "server"]);
  });

  it("honours the level from config", () => {
    const logs = fresh();
    const log = createLogger({ dir: logs, level: "warn", clock });
    log.debug("noise");
    log.info("also noise");
    log.error("real problem");
    const lines = readLogs({ dir: logs, limit: 10 });
    expect(lines.map((l) => l.message)).toEqual(["real problem"]);
  });

  it("never writes a secret value, a token or an Authorization header", () => {
    const logs = fresh();
    const redactor = createRedactor([{ name: "crm_key", value: "crm-live-9f8e7d6c5b4a" }]);
    const log = createLogger({
      dir: logs,
      level: "debug",
      clock,
      redactText: (t) => redactor.redactText(t).text,
    });
    log.info("Calling the CRM with crm-live-9f8e7d6c5b4a");
    log.info("Request failed", {
      authorization: "Bearer abcdef1234567890",
      url: "https://crm.example.org/?key=crm-live-9f8e7d6c5b4a",
      headers: { Authorization: "Bearer zzzzzzzz1111111" },
      apiKey: "plain",
      note: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789 leaked",
    });
    log.warn("curl -H 'Authorization: Bearer secret-token-value-12345' https://example.org");
    const raw = readFileSync(join(logs, "server.log"), "utf8");
    for (const secret of [
      "crm-live-9f8e7d6c5b4a",
      "abcdef1234567890",
      "zzzzzzzz1111111",
      "ghp_abcdef",
      "secret-token-value-12345",
      '"plain"',
    ]) {
      expect(raw).not.toContain(secret);
    }
    expect(raw).toContain("secret:crm_key");
  });

  it("scrubs known credential shapes", () => {
    expect(scrubKnownShapes("Authorization: Basic dXNlcjpwYXNz")).toBe("Authorization: [redacted]");
    expect(scrubKnownShapes("Bearer abcdefghijkl")).toBe("Bearer [redacted]");
    expect(scrubKnownShapes("-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----")).toBe(
      "[redacted]",
    );
    expect(scrubKnownShapes("plain text stays")).toBe("plain text stays");
  });

  it("rotates a component's file at the size limit and keeps the newest files", () => {
    const logs = fresh();
    const log = createLogger({ dir: logs, level: "info", clock, maxFileBytes: 500, filesKept: 3 });
    for (let i = 0; i < 60; i++) log.info(`line number ${i} with some padding to make it longer`);
    const names = readdirSync(logs).sort();
    expect(names).toEqual(["server.log", "server.log.1", "server.log.2"]);
    for (const n of names) expect(statSync(join(logs, n)).size).toBeLessThanOrEqual(500);
    // The newest lines survive, oldest are gone.
    const all = readLogs({ dir: logs, limit: 100 });
    expect(all.at(-1)?.message).toContain("line number 59");
    expect(all[0]?.message).not.toContain("line number 0 ");
    expect(all.map((l) => l.time)).toEqual([...all.map((l) => l.time)].sort());
  });

  it("continues an existing file after a restart", () => {
    const logs = fresh();
    createLogger({ dir: logs, level: "info", clock, maxFileBytes: 400, filesKept: 3 }).info(
      "before restart ".repeat(10),
    );
    const again = createLogger({ dir: logs, level: "info", clock, maxFileBytes: 400, filesKept: 3 });
    again.info("after restart ".repeat(10));
    again.info("after restart again ".repeat(10));
    expect(existsSync(join(logs, "server.log.1"))).toBe(true);
  });

  it("keeps each space's VM console in its own file and reads it by space", () => {
    const logs = fresh();
    const log = createLogger({ dir: logs, level: "info", clock });
    log.console("spc_alpha", "booting kernel\n");
    log.console("spc_beta", "booting other kernel\n");
    log.child("jobs").info("started", { space: "spc_alpha" });
    expect(existsSync(join(logs, "spaces", "spc_alpha", "vm-console.log"))).toBe(true);
    const alpha = readLogs({ dir: logs, space: "spc_alpha", limit: 10 });
    expect(alpha.map((l) => l.message)).toEqual(["booting kernel", "started"]);
    expect(readLogs({ dir: logs, component: "vm-console", limit: 10 })).toHaveLength(2);
    expect(logComponents(logs)).toContain("vm-console");
  });

  it("filters by component, level and time, and returns the newest lines", () => {
    const logs = fresh();
    const log = createLogger({ dir: logs, level: "debug", clock });
    log.child("a").debug("a-debug");
    log.child("a").error("a-error");
    log.child("b").info("b-info");
    expect(readLogs({ dir: logs, component: "a", level: "error", limit: 10 }).map((l) => l.message)).toEqual([
      "a-error",
    ]);
    expect(readLogs({ dir: logs, limit: 2 }).map((l) => l.message)).toEqual(["a-error", "b-info"]);
    const t = readLogs({ dir: logs, limit: 10 })[1]?.time as string;
    expect(readLogs({ dir: logs, since: t, limit: 10 }).map((l) => l.message)).toEqual(["a-error", "b-info"]);
  });

  it("makes safe file names from component names, and survives an unwritable folder", () => {
    const logs = fresh();
    const log = createLogger({ dir: logs, level: "info", clock });
    log.child("../../etc/passwd").info("x");
    expect(readdirSync(logs)).toEqual(["etc-passwd.log"]);
    // A file where the folder should be: writing fails quietly.
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "file");
    expect(() => createLogger({ dir: join(blocked, "logs"), level: "info", clock }).info("x")).not.toThrow();
    mkdirSync(join(logs, "empty"), { recursive: true });
  });

  it("skips lines that are not log lines", () => {
    const logs = fresh();
    mkdirSync(logs, { recursive: true });
    writeFileSync(
      join(logs, "odd.log"),
      'not json\n{"time":"2026-06-01T00:00:00.000Z","level":"info","component":"odd","message":"ok"}\n{"nope":1}\n',
    );
    expect(readLogs({ dir: logs, limit: 10 }).map((l) => l.message)).toEqual(["ok"]);
  });
});
