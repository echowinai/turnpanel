import { findHarness } from "@turnpanel/api/harnesses";
import { describe, expect, it } from "vitest";
import { FakeLauncher } from "./fake-process.js";
import {
  claudeRateLimitUsage,
  claudeUsage,
  codexUsage,
  grokUsage,
  HarnessUsageReports,
  probeHarnessUsage,
  windowName,
} from "./usage.js";

const reset = "2026-11-01T12:00:00.000Z";

describe("account allowance normalization", () => {
  it("keeps Codex buckets distinct and missing utilization unknown", () => {
    const windows = codexUsage({
      rateLimitsByLimitId: {
        codex: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: Date.parse(reset) / 1000 } },
        premium: { limitName: "Premium models", secondary: { windowDurationMins: 10080, resetsAt: null } },
      },
    });
    expect(windows).toEqual([
      { id: "codex:primary", label: "5 hours", usedPercent: 25, resetsAt: reset },
      { id: "premium:secondary", label: "Premium models · Weekly", usedPercent: null, resetsAt: null },
    ]);
  });

  it("names any Codex window length in words, never in raw minutes", () => {
    const windows = codexUsage({
      rateLimits: { primary: { usedPercent: 14, windowDurationMins: 43_200, resetsAt: null } },
    });
    expect(windows).toEqual([{ id: "codex:primary", label: "30 days", usedPercent: 14, resetsAt: null }]);
    expect([300, 60, 1_440, 2_880, 10_080, 20_160, 90].map(windowName)).toEqual([
      "5 hours",
      "1 hour",
      "Daily",
      "2 days",
      "Weekly",
      "2 weeks",
      "90 min",
    ]);
  });

  it("reads Claude windows and model allowances without treating API accounts as unlimited", () => {
    expect(claudeUsage({ rate_limits_available: false })).toEqual([]);
    expect(
      claudeUsage({
        rate_limits: {
          five_hour: { utilization: 0, resets_at: reset },
          seven_day: null,
          model_scoped: [{ display_name: "Demo model", utilization: 45, resets_at: reset }],
        },
      }),
    ).toEqual([
      { id: "five_hour", label: "5 hours", usedPercent: 0, resetsAt: reset },
      { id: "model:0", label: "Demo model weekly", usedPercent: 45, resetsAt: reset },
    ]);
  });

  it("reads a Claude job's rate_limit_event, whose utilization is a fraction", () => {
    const epoch = Date.parse(reset) / 1000;
    expect(
      claudeRateLimitUsage({
        status: "allowed",
        resetsAt: epoch,
        rateLimitType: "five_hour",
        unifiedWindows: {
          five_hour: { utilization: 0.16, resetsAt: epoch, status: "allowed" },
          seven_day: { utilization: 0.3, resetsAt: epoch, status: "allowed" },
          overage: { utilization: 0, status: "rejected" },
        },
      }),
    ).toEqual([
      { id: "five_hour", label: "5 hours", usedPercent: 16, resetsAt: reset },
      { id: "seven_day", label: "Weekly", usedPercent: 30, resetsAt: reset },
    ]);
    // Older CLIs send only the window that changed.
    expect(
      claudeRateLimitUsage({ status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.9 }),
    ).toEqual([{ id: "seven_day", label: "Weekly", usedPercent: 90, resetsAt: null }]);
    expect(claudeRateLimitUsage({ status: "allowed" })).toEqual([]);
  });

  it("names the overage-included weekly window as Fable's allowance", () => {
    const epoch = Date.parse(reset) / 1000;
    expect(
      claudeRateLimitUsage({
        status: "allowed",
        unifiedWindows: {
          five_hour: { utilization: 0.1, resetsAt: epoch },
          seven_day_overage_included: { utilization: 0.25, resetsAt: epoch, status: "allowed" },
        },
      }),
    ).toEqual([
      { id: "five_hour", label: "5 hours", usedPercent: 10, resetsAt: reset },
      { id: "seven_day_fable", label: "Fable weekly", usedPercent: 25, resetsAt: reset },
    ]);
  });

  it("keeps a window only some replies carry until it resets", () => {
    let now = Date.parse("2026-11-01T12:00:00Z");
    const reports = new HarnessUsageReports(() => now);
    const week = "2026-11-06T08:00:00.000Z";
    const fable = { id: "seven_day_fable", label: "Fable weekly", usedPercent: 25, resetsAt: week };
    reports.report(
      "ada",
      "claude-code",
      [{ id: "seven_day", label: "Weekly", usedPercent: 40, resetsAt: week }, fable],
      "g1",
    );
    // A reply from another model carries no Fable window: the last Fable reading stays.
    reports.report(
      "ada",
      "claude-code",
      [{ id: "seven_day", label: "Weekly", usedPercent: 41, resetsAt: week }],
      "g1",
    );
    expect(reports.get("ada", "claude-code", "g1")?.windows).toEqual([
      { id: "seven_day", label: "Weekly", usedPercent: 41, resetsAt: week },
      fable,
    ]);
    // Another sign-in starts afresh, and a window past its reset is dropped.
    reports.report(
      "ada",
      "claude-code",
      [{ id: "five_hour", label: "5 hours", usedPercent: 1, resetsAt: null }],
      "g2",
    );
    expect(reports.get("ada", "claude-code", "g2")?.windows.map((w) => w.id)).toEqual(["five_hour"]);
    now = Date.parse("2026-11-07T00:00:00Z");
    reports.report(
      "ada",
      "claude-code",
      [{ id: "five_hour", label: "5 hours", usedPercent: 2, resetsAt: null }],
      "g1",
    );
    expect(reports.get("ada", "claude-code", "g1")?.windows.map((w) => w.id)).toEqual(["five_hour"]);
  });

  it("reads Grok credits, including accounts with only cap and used amounts", () => {
    expect(
      grokUsage({
        config: { creditUsagePercent: 10, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: reset } },
      })[0],
    ).toMatchObject({ label: "Weekly credits", usedPercent: 10, resetsAt: reset });
    expect(
      grokUsage({ config: { onDemandCap: { val: 50 }, onDemandUsed: { val: 20 } } })[0]?.usedPercent,
    ).toBe(40);
    expect(grokUsage({ config: { onDemandCap: { val: 0 }, onDemandUsed: { val: 0 } } })).toEqual([]);
  });
});

for (const id of ["codex", "claude-code", "grok"]) {
  it(`queries ${id} through its control protocol without inference and closes the process`, async () => {
    const launcher = new FakeLauncher();
    launcher.prepare = (process) => {
      process.onWrite = (message) => {
        if (id === "claude-code") {
          const request = message.request as { subtype: string };
          expect(["initialize", "get_usage"]).toContain(request.subtype);
          if (request.subtype === "get_usage")
            expect(message.request).toMatchObject({ skip_behaviors: true });
          process.emit({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: message.request_id,
              response:
                request.subtype === "get_usage"
                  ? { rate_limits: { five_hour: { utilization: 30, resets_at: reset } } }
                  : {},
            },
          });
        } else if (message.id !== undefined) {
          expect(["initialize", "account/rateLimits/read", "_x.ai/billing"]).toContain(message.method);
          const result =
            message.method === "account/rateLimits/read"
              ? { rateLimits: { primary: { usedPercent: 30 } } }
              : message.method === "_x.ai/billing"
                ? { config: { creditUsagePercent: 30 } }
                : { protocolVersion: 1, agentCapabilities: {} };
          process.emit({ jsonrpc: "2.0", id: message.id, result });
        }
      };
    };
    const entry = findHarness(id);
    if (!entry) throw new Error("Missing harness fixture");
    const windows = await probeHarnessUsage({
      entry,
      launcher,
      command: `/opt/demo/${id}`,
      user: "m-sam",
      home: "/home/m-sam",
      timeoutMs: 1000,
    });
    expect(windows[0]?.usedPercent).toBe(30);
    expect(launcher.processes[0]?.stdinClosed).toBe(true);
    expect(launcher.starts[0]?.user).toBe("m-sam");
    if (id === "claude-code")
      expect(launcher.starts[0]?.env.CLAUDE_CODE_OAUTH_SCOPES).toBe("user:inference user:profile");
  });
}

it("terminates a probe that never answers", async () => {
  const launcher = new FakeLauncher();
  const entry = findHarness("codex");
  if (!entry) throw new Error("Missing harness fixture");
  await expect(
    probeHarnessUsage({
      entry,
      launcher,
      command: "/opt/demo/codex",
      user: "m-sam",
      home: "/home/m-sam",
      timeoutMs: 10,
    }),
  ).rejects.toThrow("timed out");
  expect(launcher.processes[0]?.stdinClosed).toBe(true);
});

it("treats invalid fractional utilization as unknown rather than a full allowance", () => {
  for (const utilization of [16, 90, -1, NaN, Infinity]) {
    expect(
      claudeRateLimitUsage({ rateLimitType: "five_hour", utilization, resetsAt: Date.parse(reset) / 1000 }),
    ).toEqual([{ id: "five_hour", label: "5 hours", usedPercent: null, resetsAt: reset }]);
  }
});
