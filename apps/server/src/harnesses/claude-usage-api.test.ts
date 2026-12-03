import { loadServerConfig } from "@turnpanel/config";
import { describe, expect, it } from "vitest";
import { ClaudeUsageApi, retryAfterMs } from "./claude-usage-api.js";
import { claudeOAuthUsage } from "./usage.js";

const TOKEN = `sk-ant-oat01-${"Qw7_zR-2".repeat(12)}AA`;
const NEWER = `sk-ant-oat01-${"Lm4_pT-8".repeat(12)}AA`;

// Modelled on the endpoint's answer: null placeholders, codenamed buckets and credits in cents.
const ANSWER = {
  five_hour: { utilization: 50.0, resets_at: "2026-11-01T17:00:00.000000+00:00" },
  seven_day: { utilization: 25.0, resets_at: "2026-11-06T08:00:00.000000+00:00" },
  seven_day_oauth_apps: null,
  seven_day_opus: null,
  seven_day_sonnet: { utilization: 12.0, resets_at: "2026-11-06T08:00:00.000000+00:00" },
  tangelo: null,
  nimbus_quill: { utilization: 0, resets_at: null },
  extra_usage: {
    is_enabled: true,
    monthly_limit: 10000,
    used_credits: 1386,
    utilization: 13.86,
    currency: "USD",
  },
};

describe("Claude's usage answer", () => {
  it("keeps the active limits with their resets and leaves placeholders out", () => {
    expect(claudeOAuthUsage(ANSWER)).toEqual([
      { id: "five_hour", label: "5 hours", usedPercent: 50, resetsAt: "2026-11-01T17:00:00.000Z" },
      { id: "seven_day", label: "Weekly", usedPercent: 25, resetsAt: "2026-11-06T08:00:00.000Z" },
      {
        id: "seven_day_sonnet",
        label: "Sonnet weekly",
        usedPercent: 12,
        resetsAt: "2026-11-06T08:00:00.000Z",
      },
      { id: "extra_usage", label: "Extra usage", usedPercent: 13.86, resetsAt: null },
    ]);
  });

  it("reads the newer limits list, names per-model limits, and shows a repeated reading once", () => {
    const windows = claudeOAuthUsage({
      five_hour: { utilization: 40, resets_at: "2026-11-01T17:00:00Z" },
      extra_usage: { is_enabled: true, utilization: null },
      limits: [
        { kind: "five_hour", percent: 40, resets_at: "2026-11-01T17:00:00Z" },
        {
          kind: "weekly_scoped",
          percent: 7,
          resets_at: "2026-11-06T08:00:00Z",
          scope: { model: { display_name: "Fable" } },
        },
        { kind: "spend", percent: 3, used: { amount_minor: 300, exponent: 2 } },
        { kind: "disabled_thing", percent: 9, resets_at: "2026-11-06T08:00:00Z", enabled: false },
        "nonsense",
        { percent: 5 },
      ],
    });
    expect(windows).toEqual([
      { id: "five_hour", label: "5 hours", usedPercent: 40, resetsAt: "2026-11-01T17:00:00.000Z" },
      { id: "seven_day_fable", label: "Fable weekly", usedPercent: 7, resetsAt: "2026-11-06T08:00:00.000Z" },
      { id: "extra_usage", label: "Extra usage", usedPercent: 3, resetsAt: null },
    ]);
  });

  it("reads promotional allowances such as Fable's under the server's label", () => {
    expect(
      claudeOAuthUsage({
        seven_day: { utilization: 25, resets_at: "2026-11-06T08:00:00Z" },
        promo_credits: [
          {
            program_id: "model_promo_fable",
            label: "Fable allowance",
            utilization: 18,
            resets_at: "2026-11-06T08:00:00Z",
            limit_dollars: 200,
          },
          { program_id: "no_label", utilization: 5, resets_at: null },
          "nonsense",
        ],
        ended_promo_credits: [{ program_id: "old", label: "Old promo", utilization: 100, resets_at: null }],
      }),
    ).toEqual([
      { id: "seven_day", label: "Weekly", usedPercent: 25, resetsAt: "2026-11-06T08:00:00.000Z" },
      {
        id: "promo_model_promo_fable",
        label: "Fable allowance",
        usedPercent: 18,
        resetsAt: "2026-11-06T08:00:00.000Z",
      },
    ]);
  });

  it("names unknown limits from their id, clamps percentages and survives any shape", () => {
    expect(
      claudeOAuthUsage({
        daily_routines: { utilization: 140, resets_at: "2026-11-02T00:00:00Z" },
        iguana_necktie: { utilization: 20, limit_dollars: 50 },
      }),
    ).toEqual([
      {
        id: "daily_routines",
        label: "Daily routines",
        usedPercent: 100,
        resetsAt: "2026-11-02T00:00:00.000Z",
      },
      { id: "iguana_necktie", label: "Credits", usedPercent: 20, resetsAt: null },
    ]);
    for (const raw of [
      null,
      undefined,
      3,
      "text",
      [],
      {},
      { limits: "x" },
      { five_hour: { utilization: "50" } },
    ])
      expect(claudeOAuthUsage(raw)).toEqual([]);
  });
});

describe("Retry-After", () => {
  it("reads seconds and HTTP dates", () => {
    const now = Date.parse("2026-11-01T12:00:00Z");
    expect(retryAfterMs("120", now)).toBe(120_000);
    expect(retryAfterMs("Sun, 01 Nov 2026 12:05:00 GMT", now)).toBe(300_000);
    expect(retryAfterMs("Sun, 01 Nov 2026 11:00:00 GMT", now)).toBe(0);
    expect(retryAfterMs(null, now)).toBeNull();
    expect(retryAfterMs("soon", now)).toBeNull();
  });
});

describe("reading an account's limits", () => {
  const config = (env: Record<string, string> = {}) =>
    loadServerConfig({ env, platform: "linux", home: "/home/sam-example" });

  function kit(responses: (() => Response)[], env: Record<string, string> = {}) {
    let clock = new Date("2026-11-01T12:00:00Z");
    const calls: { url: string; auth: string | null; beta: string | null }[] = [];
    const api = new ClaudeUsageApi({
      config: config(env),
      clock: () => clock,
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(url),
          auth: headers.get("authorization"),
          beta: headers.get("anthropic-beta"),
        });
        const next = responses.shift();
        if (!next) throw new Error("offline");
        return next();
      },
    });
    return {
      api,
      calls,
      advance: (ms: number) => {
        clock = new Date(clock.getTime() + ms);
      },
    };
  }
  const json =
    (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...headers },
      });

  it("sends the kept token only to the usage endpoint and reads each account once a minute", async () => {
    const k = kit([json(ANSWER), json(ANSWER)]);
    const first = await k.api.read("usr_priya", () => TOKEN);
    expect(first).toMatchObject({ kind: "windows" });
    expect(k.calls).toEqual([
      { url: "https://api.anthropic.com/api/oauth/usage", auth: `Bearer ${TOKEN}`, beta: "oauth-2025-04-20" },
    ]);
    expect(await k.api.read("usr_priya", () => TOKEN)).toEqual(first);
    expect(k.calls).toHaveLength(1);
    k.advance(61_000);
    await k.api.read("usr_priya", () => TOKEN);
    expect(k.calls).toHaveLength(2);
  });

  it("coalesces reads that arrive together", async () => {
    const k = kit([json(ANSWER)]);
    const [a, b] = await Promise.all([
      k.api.read("usr_priya", () => TOKEN),
      k.api.read("usr_priya", () => TOKEN),
    ]);
    expect(a).toEqual(b);
    expect(k.calls).toHaveLength(1);
  });

  it("reads the token again when it is refused, and says expired only when the fresh one is refused too", async () => {
    let kept = TOKEN;
    const k = kit([json({ error: `invalid token ${TOKEN}` }, 401), json(ANSWER)]);
    const reading = await k.api.read("usr_priya", () => {
      const now = kept;
      kept = NEWER;
      return now;
    });
    expect(reading).toMatchObject({ kind: "windows" });
    expect(k.calls.map((c) => c.auth)).toEqual([`Bearer ${TOKEN}`, `Bearer ${NEWER}`]);

    const stale = kit([json({}, 401)]);
    expect(await stale.api.read("usr_priya", () => TOKEN)).toEqual({ kind: "expired" });
    expect(stale.calls).toHaveLength(1);
    expect(JSON.stringify(await stale.api.read("usr_priya", () => TOKEN))).not.toContain(TOKEN);
  });

  it("honours Retry-After and pauses that account until then", async () => {
    const k = kit([json({}, 429, { "retry-after": "300" }), json(ANSWER)]);
    expect(await k.api.read("usr_priya", () => TOKEN)).toEqual({
      kind: "rate_limited",
      retryAt: new Date("2026-11-01T12:05:00Z"),
    });
    k.advance(200_000);
    expect(await k.api.read("usr_priya", () => TOKEN)).toMatchObject({ kind: "rate_limited" });
    expect(k.calls).toHaveLength(1);
    k.advance(100_000);
    expect(await k.api.read("usr_priya", () => TOKEN)).toMatchObject({ kind: "windows" });
    expect(k.calls).toHaveLength(2);
  });

  it("backs off further each time it is rate limited without a Retry-After", async () => {
    const k = kit([json({}, 429), json({}, 429), json({}, 429)]);
    const waits: number[] = [];
    let at = Date.parse("2026-11-01T12:00:00Z");
    for (let i = 0; i < 3; i++) {
      const reading = await k.api.read("usr_priya", () => TOKEN);
      if (reading.kind !== "rate_limited") throw new Error("expected a pause");
      waits.push(reading.retryAt.getTime() - at);
      k.advance(reading.retryAt.getTime() - at);
      at = reading.retryAt.getTime();
    }
    expect(waits).toEqual([60_000, 120_000, 240_000]);
  });

  it("leaves the CLI to answer on anything else, and calls nothing while air-gapped", async () => {
    for (const response of [
      json({}, 500),
      json({}, 403),
      () => new Response("<html>proxy</html>", { status: 200 }),
      json({ brand_new_shape: true }),
    ]) {
      const k = kit([response]);
      expect(await k.api.read("usr_priya", () => TOKEN)).toEqual({ kind: "unavailable" });
    }
    const offline = kit([]);
    expect(await offline.api.read("usr_priya", () => TOKEN)).toEqual({ kind: "unavailable" });
    const gapped = kit([json(ANSWER)], { TURNPANEL_AIR_GAP: "on" });
    expect(await gapped.api.read("usr_priya", () => TOKEN)).toEqual({ kind: "unavailable" });
    expect(gapped.calls).toHaveLength(0);
    const signedOut = kit([json(ANSWER)]);
    expect(await signedOut.api.read("usr_priya", () => undefined)).toEqual({ kind: "unavailable" });
    expect(signedOut.calls).toHaveLength(0);
  });

  describe("the account's email", () => {
    const PROFILE = {
      account: { uuid: "acc_1", email: "priya@example.org", full_name: "Priya Example" },
      organization: { uuid: "org_1", name: "Example" },
    };

    it("reads it from Claude's profile with the kept token, once per token", async () => {
      const k = kit([json(PROFILE), json({ account: { email: "priya.work@example.org" } })]);
      expect(await k.api.email("usr_priya", () => TOKEN)).toBe("priya@example.org");
      expect(k.calls).toEqual([
        {
          url: "https://api.anthropic.com/api/oauth/profile",
          auth: `Bearer ${TOKEN}`,
          beta: "oauth-2025-04-20",
        },
      ]);
      k.advance(60 * 60_000);
      expect(await k.api.email("usr_priya", () => TOKEN)).toBe("priya@example.org");
      expect(k.calls).toHaveLength(1);
      // Another sign-in is another account.
      expect(await k.api.email("usr_priya", () => NEWER)).toBe("priya.work@example.org");
      expect(k.calls).toHaveLength(2);
    });

    it("asks Claude Code's start-up call when the profile refuses a setup-token, and keeps what it says", async () => {
      // A setup-token only grants inference: the profile refuses it, the start-up call still names the account.
      const k = kit([
        json({ error: { type: "permission_error", message: `scope ${TOKEN}` } }, 403),
        json({ oauth_account: { account_uuid: "acc_1", account_email: "priya@example.org" } }),
      ]);
      expect(await k.api.email("usr_priya", () => TOKEN)).toBe("priya@example.org");
      expect(k.calls).toEqual([
        {
          url: "https://api.anthropic.com/api/oauth/profile",
          auth: `Bearer ${TOKEN}`,
          beta: "oauth-2025-04-20",
        },
        {
          url: "https://api.anthropic.com/api/claude_cli/bootstrap",
          auth: `Bearer ${TOKEN}`,
          beta: "oauth-2025-04-20",
        },
      ]);
      k.advance(60 * 60_000);
      expect(await k.api.email("usr_priya", () => TOKEN)).toBe("priya@example.org");
      expect(k.calls).toHaveLength(2);
    });

    it("takes two refusals as final for that token and tries again later after anything else", async () => {
      const refused = kit([json({}, 403), json({}, 403), json(PROFILE)]);
      expect(await refused.api.email("usr_priya", () => TOKEN)).toBeNull();
      refused.advance(60 * 60_000);
      expect(await refused.api.email("usr_priya", () => TOKEN)).toBeNull();
      expect(refused.calls).toHaveLength(2);

      const flaky = kit([json({}, 500), json({}, 403), json(PROFILE)]);
      expect(await flaky.api.email("usr_priya", () => TOKEN)).toBeNull();
      expect(await flaky.api.email("usr_priya", () => TOKEN)).toBeNull();
      expect(flaky.calls).toHaveLength(2);
      flaky.advance(11 * 60_000);
      expect(await flaky.api.email("usr_priya", () => TOKEN)).toBe("priya@example.org");

      const offline = kit([json({}, 403), json({}, 502)]);
      expect(await offline.api.email("usr_priya", () => TOKEN)).toBeNull();
      offline.advance(11 * 60_000);
      expect(await offline.api.email("usr_priya", () => TOKEN)).toBeNull();
      expect(offline.calls).toHaveLength(4);
    });

    it("returns only a plausible address, and calls nothing while air-gapped or signed out", async () => {
      for (const body of [{}, { account: { email: "not an address" } }, { account: "x" }, [], null]) {
        const k = kit([json(body)]);
        expect(await k.api.email("usr_priya", () => TOKEN)).toBeNull();
      }
      const gapped = kit([json(PROFILE)], { TURNPANEL_AIR_GAP: "on" });
      expect(await gapped.api.email("usr_priya", () => TOKEN)).toBeNull();
      expect(gapped.calls).toHaveLength(0);
      const signedOut = kit([json(PROFILE)]);
      expect(await signedOut.api.email("usr_priya", () => undefined)).toBeNull();
      expect(signedOut.calls).toHaveLength(0);
    });
  });

  describe("models", () => {
    const LIST = { data: [{ id: "claude-fable-9", display_name: "Claude Fable 9", capabilities: {} }] };
    const JSON_OK = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200 });
    const FABLE = [{ id: "claude-fable-9", label: "Fable 9", effort: [] }];

    it("reads the list with the kept token and reuses it for ten minutes", async () => {
      const t = kit([JSON_OK(LIST), JSON_OK({ data: [{ id: "claude-next" }] })]);
      expect(await t.api.models("usr_priya", () => TOKEN)).toEqual(FABLE);
      expect(t.calls).toEqual([
        {
          url: "https://api.anthropic.com/v1/models?limit=1000",
          auth: `Bearer ${TOKEN}`,
          beta: "oauth-2025-04-20",
        },
      ]);
      t.advance(9 * 60_000);
      expect(await t.api.models("usr_priya", () => TOKEN)).toEqual(FABLE);
      expect(t.calls).toHaveLength(1);
      t.advance(2 * 60_000);
      expect((await t.api.models("usr_priya", () => TOKEN))?.[0]?.id).toBe("claude-next");
      expect(t.calls).toHaveLength(2);
    });

    it("keeps offering the last good list when a read fails, and waits a minute before trying again", async () => {
      const t = kit([JSON_OK(LIST), () => new Response("no", { status: 500 }), JSON_OK({ data: [] })]);
      await t.api.models("usr_priya", () => TOKEN);
      t.advance(11 * 60_000);
      expect(await t.api.models("usr_priya", () => TOKEN)).toEqual(FABLE);
      expect(t.calls).toHaveLength(2);
      expect(await t.api.models("usr_priya", () => TOKEN)).toEqual(FABLE);
      expect(t.calls).toHaveLength(2);
      t.advance(61_000);
      expect(await t.api.models("usr_priya", () => TOKEN)).toEqual(FABLE);
      expect(t.calls).toHaveLength(3);
    });

    it("asks again for a new sign-in", async () => {
      const t = kit([JSON_OK(LIST), JSON_OK({ data: [{ id: "claude-next" }] })]);
      await t.api.models("usr_priya", () => TOKEN);
      expect((await t.api.models("usr_priya", () => NEWER))?.[0]?.id).toBe("claude-next");
      expect(t.calls.map((c) => c.auth)).toEqual([`Bearer ${TOKEN}`, `Bearer ${NEWER}`]);
    });

    it("has no list when refused, offline, signed out or air-gapped", async () => {
      const refused = kit([() => new Response("no", { status: 403 })]);
      expect(await refused.api.models("usr_priya", () => TOKEN)).toBeUndefined();
      const offline = kit([]);
      expect(await offline.api.models("usr_priya", () => TOKEN)).toBeUndefined();
      const signedOut = kit([]);
      expect(await signedOut.api.models("usr_priya", () => undefined)).toBeUndefined();
      expect(signedOut.calls).toHaveLength(0);
      const airGapped = kit([], { TURNPANEL_AIR_GAP: "on" });
      expect(await airGapped.api.models("usr_priya", () => TOKEN)).toBeUndefined();
      expect(airGapped.calls).toHaveLength(0);
    });
  });
});
