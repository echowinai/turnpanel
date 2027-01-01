import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { healthTools } from "@turnpanel/api";
import { loadServerConfig } from "@turnpanel/config";
import { afterEach, describe, expect, it } from "vitest";
import type { AddonClient } from "../addon/client.js";
import { type FakeAddon, fakeAddonClient, startFakeAddon } from "../addon/testing/fake-addon.js";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { createRedactor } from "../secrets/redact.js";
import { apiKey, FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { createLogger } from "./logger.js";
import { HealthService } from "./service.js";
import { registerHealthTools } from "./tools.js";

const tools = healthTools;
type HealthCheckResult = healthTools.HealthCheckResult;

const NOW = new Date("2026-06-01T12:00:00Z");
const SAM = "usr_sam"; // space admin of alpha
const PRIYA = "usr_priya"; // member
const ADA = "usr_ada"; // workspace admin

let root: string;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

interface Options {
  audit?: Omit<import("./facts.js").HealthSources["audit"], "dir">;
  env?: Record<string, string>;
  vm?: { available: boolean; reason: string };
  fetch?: typeof fetch;
  onCritical?: (c: HealthCheckResult) => void;
  spaces?: { id: string; name: string; status: "running" | "crashed" | "stopped" }[];
  smtpOk?: boolean;
  addon?: AddonClient;
  accountToken?: () => Promise<string | undefined>;
}

function build(opts: Options = {}) {
  root = mkdtempSync(join(tmpdir(), "tp-health-"));
  const dataDir = join(root, "data");
  mkdirSync(join(dataDir, "audit"), { recursive: true });
  chmodSync(dataDir, 0o700);
  const config = loadServerConfig({
    env: { TURNPANEL_DATA_DIR: dataDir, ...opts.env },
    platform: "linux",
    home: root,
  });
  const logsDir = join(dataDir, "node", "logs");
  const redactor = createRedactor([{ name: "smtp_pass", value: "hunter2-hunter2" }]);
  const redactText = (t: string) => redactor.redactText(t).text;
  const logger = createLogger({ dir: logsDir, level: "debug", clock: () => NOW, redactText });
  const service = new HealthService({
    sources: {
      config,
      dataDir,
      clock: () => NOW,
      secretKeySource: () => "key-file",
      audit: {
        dir: join(dataDir, "audit"),
        verify: async () => {},
        refresh: async () => {},
        status: () => ({
          progress: 12,
          mode: "full",
          completedAt: NOW.getTime(),
          result: { ok: true, events: 12, seals: 1, firstBreak: null },
        }),
        ...opts.audit,
      },
      vmCapability: () => opts.vm ?? { available: true, reason: "The hypervisor is available." },
      spaces: () => opts.spaces ?? [{ id: "spc_alpha", name: "Sales", status: "running" }],
      probeTcp: async () => ({ ok: opts.smtpOk ?? true }),
    },
    report: {
      logsDir,
      version: "0.0.0",
      redactText,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      ...(opts.addon ? { addon: opts.addon } : {}),
      ...(opts.accountToken ? { accountToken: opts.accountToken } : {}),
    },
    ...(opts.onCritical ? { onCritical: opts.onCritical } : {}),
  });
  const facts = new FakeFacts()
    .person(SAM, "member")
    .person(PRIYA, "member")
    .person(ADA, "admin")
    .space("spc_alpha")
    .space("spc_beta")
    .member(SAM, "spc_alpha", "admin")
    .member(PRIYA, "spc_alpha", "member");
  const audit = new MemoryAudit();
  const registry = new ToolRegistry(
    new Broker(facts),
    audit,
    Object.values(tools).filter((v) => typeof v === "object" && "exposure" in v) as ConstructorParameters<
      typeof ToolRegistry
    >[2],
  );
  registerHealthTools(registry, { service });
  const call = (principal: ReturnType<typeof session>, tool: string, input: unknown = {}) =>
    registry.call({ principal, tool, input });
  return { service, logger, call, audit, dataDir, logsDir, config };
}

describe("the health service", () => {
  it("runs the checks from real facts and returns failing ones first", async () => {
    const { service } = build({
      vm: { available: false, reason: "/dev/kvm isn't there." },
      smtpOk: false,
      env: { TURNPANEL_SMTP_HOST: "mail.example.org" },
    });
    const readout = await service.run();
    expect(readout.overall).toBe("critical");
    expect(readout.checks[0]).toMatchObject({ id: "node.virtualisation", status: "critical" });
    const byId = new Map(readout.checks.map((c) => [c.id, c]));
    expect(byId.get("node.disk_free")?.status).toMatch(/pass|warn|critical/);
    // Windows has no modes to check, so the check says so instead of passing.
    expect(byId.get("node.data_permissions")?.status).toBe(process.platform === "win32" ? "info" : "pass");
    expect(byId.get("node.secret_key")?.status).toBe("pass");
    expect(byId.get("node.audit_writable")?.status).toBe("pass");
    expect(byId.get("node.audit_chain")?.detail).toContain("12 events and 1 seals");
    expect(byId.get("workspace.mail")).toMatchObject({ status: "warn" });
    expect(byId.get("workspace.air_gap")?.status).toBe("pass");
    expect(readout.checkedAt).toBe(NOW.toISOString());
  });

  it.skipIf(process.platform === "win32")(
    "reports an unreadable data folder permission problem on POSIX",
    async () => {
      const { service, dataDir } = build();
      chmodSync(dataDir, 0o755);
      const check = (await service.run()).checks.find((c) => c.id === "node.data_permissions");
      expect(check?.status).toBe("warn");
    },
  );

  it("reads a certificate file's expiry when HTTPS uses files", async () => {
    const { service } = build({
      env: { TURNPANEL_HTTPS_MODE: "files", TURNPANEL_HTTPS_CERT_FILE: "/nonexistent/cert.pem" },
    });
    const cert = (await service.run()).checks.find((c) => c.id === "node.https_certificate");
    expect(cert?.status).toBe("warn");
    expect(cert?.detail).toMatch(/couldn't be read/);
  });

  it("shows air-gapped mode on the page", async () => {
    const { service } = build({ env: { TURNPANEL_AIR_GAP: "on" } });
    expect((await service.run()).checks.find((c) => c.id === "workspace.air_gap")?.detail).toMatch(
      /Air-gapped mode is on/,
    );
  });

  it("notifies once when a check turns critical, and again after it recovers", async () => {
    const seen: string[] = [];
    let status = "crashed" as "running" | "crashed";
    const { service } = build({ onCritical: (c) => seen.push(c.id), spaces: [] });
    // Swap the spaces source after build by running with a mutable list.
    const spaces = [{ id: "spc_alpha", name: "Sales", status }];
    (service as unknown as { deps: { sources: { spaces: () => typeof spaces } } }).deps.sources.spaces = () =>
      spaces;
    await service.run();
    await service.run();
    expect(seen).toEqual(["space.vm_running"]);
    status = "running";
    spaces[0] = { id: "spc_alpha", name: "Sales", status };
    await service.run();
    spaces[0] = { id: "spc_alpha", name: "Sales", status: "crashed" };
    await service.run();
    expect(seen).toEqual(["space.vm_running", "space.vm_running"]);
  });
});

describe("health.* tools", () => {
  it("shows organization admins everything and space admins only their space", async () => {
    const { call } = build({
      spaces: [
        { id: "spc_alpha", name: "Sales", status: "running" },
        { id: "spc_beta", name: "Legal", status: "crashed" },
      ],
    });
    const all = (await call(session(ADA), "health.checks")) as {
      checks: { id: string; spaceId: string | null }[];
      overall: string;
    };
    expect(all.checks.some((c) => c.id === "node.disk_free")).toBe(true);
    expect(all.checks.filter((c) => c.id === "space.vm_running")).toHaveLength(2);
    expect(all.overall).toBe("critical");

    const mine = (await call(session(SAM), "health.checks", { space: "spc_alpha" })) as {
      checks: { id: string; spaceId: string | null }[];
      overall: string;
    };
    expect(mine.checks.map((c) => [c.id, c.spaceId])).toEqual([["space.vm_running", "spc_alpha"]]);
    expect(mine.overall).toBe("pass");

    // Not theirs, not an admin, not allowed at all.
    await expect(call(session(SAM), "health.checks", { space: "spc_beta" })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(call(session(SAM), "health.checks")).rejects.toMatchObject({ code: "forbidden" });
    await expect(call(session(PRIYA), "health.checks", { space: "spc_alpha" })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      call(jobToken(SAM, "spc_alpha"), "health.checks", { space: "spc_alpha" }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("is for people signed in, not for keys", async () => {
    const { call } = build();
    await expect(
      call(apiKey(SAM, "manage", ["spc_alpha"]), "health.checks", { space: "spc_alpha" }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("serves logs by component, level and space, for the right people", async () => {
    const { call, logger } = build();
    logger.child("harness").info("Job started", { space: "spc_alpha", job: "job_1" });
    logger.child("harness").error("Job crashed", { space: "spc_beta" });
    logger.console("spc_alpha", "login: ");
    const all = (await call(session(ADA), "health.logs", { level: "info" })) as {
      lines: { message: string }[];
      components: string[];
    };
    expect(all.lines.map((l) => l.message)).toEqual(
      expect.arrayContaining(["Job started", "Job crashed", "login: "]),
    );
    expect(all.components).toEqual(expect.arrayContaining(["harness", "vm-console"]));
    const alpha = (await call(session(SAM), "health.logs", { space: "spc_alpha" })) as {
      lines: { message: string }[];
    };
    expect(alpha.lines.map((l) => l.message).sort()).toEqual(["Job started", "login: "]);
    await expect(call(session(SAM), "health.logs", { space: "spc_beta" })).rejects.toMatchObject({
      code: "not_found",
    });
    const errors = (await call(session(ADA), "health.logs", { level: "error" })) as {
      lines: { message: string }[];
    };
    expect(errors.lines.map((l) => l.message)).toEqual(["Job crashed"]);
  });
});

describe("Report a problem", () => {
  const create = (call: ReturnType<typeof build>["call"], who = ADA, extra: Record<string, unknown> = {}) =>
    call(session(who), "health.report", {
      action: "create",
      description: "Jobs keep stopping after a minute.",
      ...extra,
    }) as Promise<{
      reportId: string;
      path: string;
      files: { name: string; bytes: number; summary: string }[];
      sentTo: string | null;
      sendUnavailable: string | null;
    }>;

  it("builds a bundle of plain files with redacted logs, saved locally, and audits it without contents", async () => {
    const { call, logger, audit } = build({
      env: { TURNPANEL_SMTP_HOST: "mail.example.org", TURNPANEL_SMTP_USERNAME: "sam@example.org" },
    });
    logger.info("SMTP login with hunter2-hunter2 failed", { space: "spc_alpha" });
    logger.info("Authorization: Bearer abcdef1234567890 rejected");
    const report = await create(call, ADA, {
      description: "Mail fails. My password is hunter2-hunter2, sorry.",
    });
    expect(report.files.map((f) => f.name).sort()).toEqual([
      "checks.json",
      "config.json",
      "description.txt",
      "logs/server.jsonl",
      "report.json",
      "versions.json",
    ]);
    expect(report.files.every((f) => f.bytes > 0)).toBe(true);
    expect(report.files.find((f) => f.name === "checks.json")?.summary).toMatch(/health check results/);

    const read = (name: string) => readFileSync(join(report.path, name), "utf8");
    const everything = report.files.map((f) => read(f.name)).join("\n");
    expect(everything).not.toContain("hunter2-hunter2");
    expect(everything).not.toContain("abcdef1234567890");
    // The configuration says what is set, not what it is.
    const config = JSON.parse(read("config.json"));
    expect(config).toMatchObject({
      smtp_host: "set",
      smtp_username: "set",
      smtp_password: "not set",
      log_level: "info",
      air_gap: false,
    });
    expect(read("config.json")).not.toContain("mail.example.org");
    // A mail account's name never appears anywhere in the bundle.
    expect(everything).not.toContain("sam@example.org");
    expect(JSON.parse(read("versions.json"))).toMatchObject({ turnpanel: "0.0.0", edition: "community" });
    expect(read("description.txt")).toContain("Mail fails.");

    // Audited by id and size, never by what is in it.
    expect(audit.events.find((e) => e.action === "health.report_created")).toMatchObject({
      actor: { id: ADA },
      target: { type: "report", id: report.reportId },
      details: { files: 6 },
    });
    expect(JSON.stringify(audit.events)).not.toContain("Mail fails");
    expect(existsSync(report.path)).toBe(true);
  });

  it("limits a space report to that space's checks and log lines", async () => {
    const { call, logger } = build({
      spaces: [
        { id: "spc_alpha", name: "Sales", status: "running" },
        { id: "spc_beta", name: "Legal", status: "crashed" },
      ],
    });
    logger.info("alpha thing", { space: "spc_alpha" });
    logger.info("beta thing", { space: "spc_beta" });
    logger.info("node-wide thing");
    const report = await create(call, SAM, { space: "spc_alpha" });
    const text = report.files.map((f) => readFileSync(join(report.path, f.name), "utf8")).join("\n");
    expect(text).toContain("alpha thing");
    expect(text).not.toContain("beta thing");
    expect(text).not.toContain("node-wide thing");
    const checks = JSON.parse(readFileSync(join(report.path, "checks.json"), "utf8")) as {
      spaceId: string;
    }[];
    expect(checks.every((c) => c.spaceId === "spc_alpha")).toBe(true);
    await expect(create(call, SAM, { space: "spc_beta" })).rejects.toMatchObject({ code: "not_found" });
    await expect(create(call, PRIYA, { space: "spc_alpha" })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("can't be sent when no support address is set, or in air-gapped mode, and says why", async () => {
    const plain = build();
    const report = await create(plain.call);
    expect(report.sendUnavailable).toMatch(/no support address/);
    await expect(
      plain.call(session(ADA), "health.report", { action: "send", reportId: report.reportId }),
    ).rejects.toMatchObject({ code: "unavailable" });
    rmSync(root, { recursive: true, force: true });

    const sealed = build({
      env: { TURNPANEL_AIR_GAP: "on", TURNPANEL_SUPPORT_REPORTS: "https://support.example.org/reports" },
    });
    const second = await create(sealed.call);
    expect(second.sendUnavailable).toMatch(/air-gapped/);
    await expect(
      sealed.call(session(ADA), "health.report", { action: "send", reportId: second.reportId }),
    ).rejects.toMatchObject({ code: "unavailable_in_air_gap" });
    rmSync(root, { recursive: true, force: true });

    const off = build({ env: { TURNPANEL_SUPPORT_REPORTS: "off" } });
    expect((await create(off.call)).sendUnavailable).toMatch(/switched off/);
  });

  it("sends only when a support address is configured, through the config module, and audits the destination only", async () => {
    const posted: { url: string; body: string }[] = [];
    const fakeFetch: typeof fetch = async (url, init) => {
      posted.push({ url: String(url), body: String(init?.body) });
      return new Response("ok");
    };
    const { call, audit } = build({
      env: { TURNPANEL_SUPPORT_REPORTS: "https://support.example.org/reports" },
      fetch: fakeFetch,
    });
    const report = await create(call);
    expect(report.sendUnavailable).toBeNull();
    expect(posted).toEqual([]);

    const sent = (await call(session(ADA), "health.report", {
      action: "send",
      reportId: report.reportId,
    })) as { sentTo: string };
    expect(sent.sentTo).toBe("support.example.org");
    expect(posted).toHaveLength(1);
    expect(posted[0]?.url).toBe("https://support.example.org/reports");
    const payload = JSON.parse(posted[0]?.body ?? "{}") as { reportId: string; files: { name: string }[] };
    expect(payload.reportId).toBe(report.reportId);
    expect(payload.files.map((f) => f.name)).toContain("description.txt");
    expect(audit.events.find((e) => e.action === "health.report_sent")).toMatchObject({
      details: { destination: "support.example.org" },
    });
    expect(JSON.stringify(audit.events.filter((e) => e.action === "health.report_sent"))).not.toContain(
      "Jobs keep stopping",
    );
    expect(JSON.parse(readFileSync(join(report.path, "report.json"), "utf8"))).toMatchObject({
      sentTo: "support.example.org",
    });
  });

  describe("through the TurnPanel add-on (addon.md §9)", () => {
    let fake: FakeAddon | undefined;
    afterEach(async () => {
      await fake?.close();
      fake = undefined;
    });

    it("sends the report to the add-on and shows the reference it answers with", async () => {
      fake = await startFakeAddon();
      const { call, audit } = build({
        addon: fakeAddonClient(fake),
        accountToken: async () => "acct-token-example-1",
      });
      const report = await create(call);
      expect(report.sendUnavailable).toBeNull();
      const sent = (await call(session(ADA), "health.report", {
        action: "send",
        reportId: report.reportId,
      })) as { sentTo: string; reference: string };
      expect(sent).toMatchObject({ sentTo: "TurnPanel support", reference: "TP-1234" });
      expect(fake.state.supportReports).toHaveLength(1);
      expect(fake.state.supportReports[0]?.account).toBe("acct-token-example-1");
      const body = fake.state.supportReports[0]?.report as { reportId: string; files: { name: string }[] };
      expect(body.reportId).toBe(report.reportId);
      expect(body.files.map((f) => f.name)).toContain("description.txt");
      expect(audit.events.find((e) => e.action === "health.report_sent")).toMatchObject({
        details: { destination: "TurnPanel support" },
      });
      expect(JSON.parse(readFileSync(join(report.path, "report.json"), "utf8"))).toMatchObject({
        sentTo: "TurnPanel support",
      });
    });

    it("sends without an account token when the account isn't connected", async () => {
      fake = await startFakeAddon();
      const { call } = build({ addon: fakeAddonClient(fake) });
      const report = await create(call);
      await call(session(ADA), "health.report", { action: "send", reportId: report.reportId });
      expect(fake.state.supportReports[0]?.account).toBeUndefined();
    });

    it("keeps the report when the add-on can't deliver it", async () => {
      fake = await startFakeAddon({ state: { servicesDown: true } });
      const { call } = build({ addon: fakeAddonClient(fake) });
      const report = await create(call);
      await expect(
        call(session(ADA), "health.report", { action: "send", reportId: report.reportId }),
      ).rejects.toThrow(/couldn't be sent.*still saved/);
      expect(existsSync(report.path)).toBe(true);
    });

    it("is not offered when the add-on lacks the support feature, or in a build with no add-on", async () => {
      fake = await startFakeAddon({ state: { features: ["account"] } });
      const old = build({ addon: fakeAddonClient(fake) });
      expect((await create(old.call)).sendUnavailable).toMatch(/can't send reports/);
      rmSync(root, { recursive: true, force: true });
      const none = build({ addon: fakeAddonClient(undefined) });
      expect((await create(none.call)).sendUnavailable).toMatch(/no TurnPanel add-on and no support address/);
    });

    it("prefers a support_reports address of the deployment's own, and off wins over the add-on", async () => {
      fake = await startFakeAddon();
      const posted: string[] = [];
      const own = build({
        env: { TURNPANEL_SUPPORT_REPORTS: "https://support.example.org/reports" },
        addon: fakeAddonClient(fake),
        fetch: async (url) => {
          posted.push(String(url));
          return new Response("ok");
        },
      });
      const report = await create(own.call);
      await own.call(session(ADA), "health.report", { action: "send", reportId: report.reportId });
      expect(posted).toEqual(["https://support.example.org/reports"]);
      expect(fake.state.supportReports).toHaveLength(0);
      rmSync(root, { recursive: true, force: true });

      const off = build({ env: { TURNPANEL_SUPPORT_REPORTS: "off" }, addon: fakeAddonClient(fake) });
      expect((await create(off.call)).sendUnavailable).toMatch(/switched off/);
    });

    it("is never offered in air-gapped mode", async () => {
      fake = await startFakeAddon();
      const { call } = build({ env: { TURNPANEL_AIR_GAP: "on" }, addon: fakeAddonClient(fake) });
      expect((await create(call)).sendUnavailable).toMatch(/air-gapped/);
    });
  });

  it("keeps the report if the send fails", async () => {
    const { call } = build({
      env: { TURNPANEL_SUPPORT_REPORTS: "https://support.example.org/inbox" },
      fetch: async () => new Response("no", { status: 502 }),
    });
    const report = await create(call);
    await expect(
      call(session(ADA), "health.report", { action: "send", reportId: report.reportId }),
    ).rejects.toThrow(/answered 502.*still saved/);
    expect(existsSync(report.path)).toBe(true);
  });

  it("refuses to send a report built for another scope or one that doesn't exist", async () => {
    const { call } = build({
      env: { TURNPANEL_SUPPORT_REPORTS: "https://support.example.org/reports" },
      fetch: async () => new Response("ok"),
    });
    const report = await create(call, SAM, { space: "spc_alpha" });
    await expect(
      call(session(ADA), "health.report", { action: "send", reportId: report.reportId }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      call(session(ADA), "health.report", { action: "send", reportId: "rpt_00000000000000000000000000" }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      call(session(ADA), "health.report", { action: "send", reportId: "../../etc" }),
    ).rejects.toMatchObject({ code: "not_found" });
    writeFileSync(join(root, "keep"), "");
  });
});

it("serves pending and stale results without waiting and shows failure until a full diagnostic completes", async () => {
  let state: import("../audit/verification.js").VerificationStatus = { progress: 0 };
  const { service } = build({
    audit: {
      status: () => state,
      refresh: async () => {
        state = { ...state, running: "full", progress: 4096 };
        await new Promise(() => {});
      },
      verify: async () => {
        state = {
          progress: 10,
          mode: "full",
          completedAt: NOW.getTime(),
          result: { ok: true, events: 10, seals: 1, firstBreak: null },
        };
      },
    },
  });
  const chain = async (force = false) =>
    (await service.run({ verifyAudit: force })).checks.find((c) => c.id === "node.audit_chain");
  expect(await chain()).toMatchObject({ status: "unknown", detail: expect.stringMatching(/pending.*4096/) });
  expect(await chain(true)).toMatchObject({ status: "pass" });
  state = { ...state, running: "incremental" };
  expect(await chain()).toMatchObject({
    status: "unknown",
    detail: expect.stringMatching(/stale.*2026.*incremental/),
  });
  state = { ...state, failed: true };
  expect(await chain()).toMatchObject({
    status: "critical",
    detail: expect.stringContaining("could not complete"),
  });
  expect(await chain(true)).toMatchObject({ status: "pass" });
});
