import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig, type ServerConfig } from "@turnpanel/config";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type FakeAddon, fakeAddonClient, startFakeAddon } from "../addon/testing/fake-addon.js";
import { TELEMETRY_QUEUE_MAX, TelemetryService } from "./service.js";

const fakes: FakeAddon[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const f of fakes.splice(0)) await f.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setup(
  o: {
    env?: Record<string, string>;
    addon?: boolean;
    state?: Parameters<typeof startFakeAddon>[0] extends infer P
      ? P extends { state?: infer S }
        ? S
        : never
      : never;
    accountToken?: () => Promise<string | undefined>;
    fetch?: typeof fetch;
    maxQueue?: number;
    facts?: () => { name: string; props: Record<string, unknown> }[];
    factsEveryMs?: number;
    consent?: () => { allowed: boolean; marker: string };
  } = {},
) {
  const dataDir = mkdtempSync(join(tmpdir(), "tp-tel-"));
  dirs.push(dataDir);
  const config: ServerConfig = loadServerConfig({
    env: { TURNPANEL_DATA_DIR: dataDir, TURNPANEL_TELEMETRY: "on", ...o.env },
    platform: "linux",
    home: dataDir,
  });
  const fake = o.addon === false ? undefined : await startFakeAddon(o.state ? { state: o.state } : {});
  if (fake) fakes.push(fake);
  const service = new TelemetryService({
    config,
    addon: fakeAddonClient(fake),
    dataDir,
    build: { version: "1.2.3", edition: "community", os: "linux", arch: "x64" },
    ...(o.accountToken ? { accountToken: o.accountToken } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.maxQueue ? { maxQueue: o.maxQueue } : {}),
    ...(o.facts ? { facts: o.facts } : {}),
    ...(o.factsEveryMs ? { factsEveryMs: o.factsEveryMs } : {}),
    ...(o.consent ? { consent: o.consent } : {}),
    flushEveryMs: 60 * 60_000,
  });
  return { service, fake, config };
}

describe("telemetry", () => {
  it("queues the workspace's facts at start and again every day it runs, and never while off", async () => {
    vi.useFakeTimers();
    try {
      const facts = () => [{ name: "workspace.size", props: { spaces: "2-5" } }];
      const { service } = await setup({ facts, factsEveryMs: 1_000 });
      service.start();
      expect(service.queued().map((e) => e.name)).toEqual(["workspace.size"]);
      vi.advanceTimersByTime(2_000);
      expect(service.queued().filter((e) => e.name === "workspace.size")).toHaveLength(3);
      await service.stop();
      const off = await setup({ facts, factsEveryMs: 1_000, env: { TURNPANEL_TELEMETRY: "off" } });
      off.service.start();
      vi.advanceTimersByTime(2_000);
      expect(off.service.queued()).toHaveLength(0);
      await off.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers queued events through the add-on in the contract's shape", async () => {
    const { service, fake } = await setup();
    service.emit("space.created");
    service.emit("workspace.size", { spaces: "2-5" });
    await service.flush();
    expect(service.queued()).toHaveLength(0);
    const [call] = fake?.state.telemetry ?? [];
    expect(call?.batch.build).toEqual({ version: "1.2.3", edition: "community", os: "linux", arch: "x64" });
    expect(call?.batch.installId).toMatch(/^[0-9a-f]{32}$/);
    expect(call?.batch.events.map((e) => e.name)).toEqual(["space.created", "workspace.size"]);
    expect(call?.batch.events[1]).toMatchObject({ props: { spaces: "2-5" } });
    expect(Date.parse(call?.batch.events[0]?.at ?? "")).not.toBeNaN();
    expect(call?.account).toBeUndefined();
  });

  it("keeps the same install id across batches and restarts", async () => {
    const a = await setup();
    a.service.emit("a");
    await a.service.flush();
    a.service.emit("b");
    await a.service.flush();
    const ids = new Set(a.fake?.state.telemetry.map((t) => t.batch.installId));
    expect(ids.size).toBe(1);
  });

  it("sends at most 500 events per batch", async () => {
    const { service, fake } = await setup();
    for (let i = 0; i < 1_200; i++) service.emit("tick", { i });
    await service.flush();
    expect(fake?.state.telemetry.map((t) => t.batch.events.length)).toEqual([500, 500, 200]);
    expect(service.queued()).toHaveLength(0);
  });

  it("keeps at most 2,000 events and drops the oldest first", async () => {
    const { service } = await setup({ addon: true, state: { telemetryDown: true } });
    for (let i = 0; i < TELEMETRY_QUEUE_MAX + 5; i++) service.emit("tick", { i });
    expect(service.queued()).toHaveLength(TELEMETRY_QUEUE_MAX);
    expect(service.queued()[0]?.props).toEqual({ i: 5 });
    expect(service.queued().at(-1)?.props).toEqual({ i: TELEMETRY_QUEUE_MAX + 4 });
  });

  it("keeps a batch the add-on can't deliver (unavailable) and sends it on the next try", async () => {
    const { service, fake } = await setup({ state: { telemetryDown: true } });
    service.emit("space.created");
    await service.flush();
    expect(service.queued()).toHaveLength(1);
    expect(fake?.state.telemetry).toHaveLength(0);
    if (fake) fake.state.telemetryDown = false;
    service.emit("job.started");
    await service.flush();
    expect(service.queued()).toHaveLength(0);
    expect(fake?.state.telemetry[0]?.batch.events.map((e) => e.name)).toEqual([
      "space.created",
      "job.started",
    ]);
  });

  it("sends nothing and queues nothing when telemetry is off, DO_NOT_TRACK is set, or the organization is air-gapped", async () => {
    const cases: { env: Record<string, string> }[] = [
      { env: { TURNPANEL_TELEMETRY: "off" } },
      { env: { DO_NOT_TRACK: "1" } },
      { env: { TURNPANEL_AIR_GAP: "on" } },
    ];
    for (const o of cases) {
      const { service, fake } = await setup(o);
      service.emit("space.created");
      await service.flush();
      expect(service.queued()).toHaveLength(0);
      expect(fake?.state.telemetry).toHaveLength(0);
      expect(service.status().sending).toBe(false);
    }
  });

  it("drops what is queued when telemetry is turned off", async () => {
    const { service, config } = await setup({ state: { telemetryDown: true } });
    service.emit("space.created");
    expect(service.queued()).toHaveLength(1);
    config.values.telemetry = false;
    await service.flush();
    expect(service.queued()).toHaveLength(0);
  });

  it("says why nothing is sent without the add-on, and queues nothing", async () => {
    const { service } = await setup({ addon: false });
    service.emit("space.created");
    expect(service.queued()).toHaveLength(0);
    expect(service.status()).toMatchObject({ sending: false, route: "none" });
    expect(service.status().reason).toMatch(/no TurnPanel add-on and no telemetry collector/);
  });

  it("says so when the add-on lacks the telemetry feature, and sends nothing", async () => {
    const { service, fake } = await setup({ state: { features: ["account"] } });
    service.emit("space.created");
    await service.flush();
    expect(fake?.state.telemetry).toHaveLength(0);
    expect(service.status().reason).toMatch(/doesn't deliver telemetry/);
  });

  it("carries the account token only when the caller supplies it (account-linked telemetry)", async () => {
    const linked = await setup({ accountToken: async () => "acct-token-example-1" });
    linked.service.emit("space.created");
    await linked.service.flush();
    expect(linked.fake?.state.telemetry[0]?.account).toBe("acct-token-example-1");

    const unlinked = await setup({ accountToken: async () => undefined });
    unlinked.service.emit("space.created");
    await unlinked.service.flush();
    expect(unlinked.fake?.state.telemetry[0]?.account).toBeUndefined();
  });

  describe("a deployment's own collector", () => {
    const COLLECTOR = "https://events.example.org/in";

    it("receives the same body directly, never the account token, and bypasses the add-on", async () => {
      const posted: { url: string; headers: Headers; body: { events: { name: string }[] } }[] = [];
      const { service, fake } = await setup({
        env: { TURNPANEL_TELEMETRY_COLLECTOR: COLLECTOR },
        accountToken: async () => "acct-token-example-1",
        fetch: (async (url: string, init: RequestInit) => {
          posted.push({
            url,
            headers: new Headers(init.headers),
            body: JSON.parse(String(init.body)) as { events: { name: string }[] },
          });
          return new Response("{}");
        }) as unknown as typeof fetch,
      });
      service.emit("space.created");
      await service.flush();
      expect(posted).toHaveLength(1);
      expect(posted[0]?.url).toBe(COLLECTOR);
      expect(posted[0]?.headers.get("x-turnpanel-account")).toBeNull();
      expect(posted[0]?.body.events.map((e) => e.name)).toEqual(["space.created"]);
      expect(fake?.state.telemetry).toHaveLength(0);
    });

    it("keeps events when the collector is down (5xx), and drops a batch it refuses (4xx)", async () => {
      let status = 503;
      const { service } = await setup({
        addon: false,
        env: { TURNPANEL_TELEMETRY_COLLECTOR: COLLECTOR },
        fetch: (async () => new Response("no", { status })) as unknown as typeof fetch,
      });
      service.emit("a");
      await service.flush();
      expect(service.queued()).toHaveLength(1);
      status = 400;
      await service.flush();
      expect(service.queued()).toHaveLength(0);
    });

    it("is off in air-gapped mode and without the setting", async () => {
      const { service } = await setup({
        addon: false,
        env: { TURNPANEL_TELEMETRY_COLLECTOR: COLLECTOR, TURNPANEL_AIR_GAP: "on" },
      });
      expect(service.route()).toEqual({ via: "none" });
      const off = await setup({
        addon: false,
        env: { TURNPANEL_TELEMETRY_COLLECTOR: COLLECTOR, TURNPANEL_TELEMETRY: "off" },
      });
      expect(off.service.route()).toEqual({ via: "none" });
    });
  });

  it("doesn't even read the organization's details while off", async () => {
    vi.useFakeTimers();
    try {
      const facts = vi.fn(() => [{ name: "workspace.size", props: { spaces: "1" } }]);
      const { service } = await setup({ facts, factsEveryMs: 1_000, env: { TURNPANEL_TELEMETRY: "off" } });
      service.start();
      vi.advanceTimersByTime(3_000);
      expect(facts).not.toHaveBeenCalled();
      await service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends nothing from before it was turned on, and the details at the next daily report", async () => {
    vi.useFakeTimers();
    try {
      const facts = () => [{ name: "workspace.size", props: { spaces: "1" } }];
      const { service, fake, config } = await setup({
        facts,
        factsEveryMs: 1_000,
        env: { TURNPANEL_TELEMETRY: "off" },
      });
      service.start();
      service.emit("space.created");
      // What Settings and setup do: the running server's setting changes.
      config.values.telemetry = true;
      expect(service.queued()).toHaveLength(0);
      service.emit("job.started");
      expect(service.queued().map((e) => e.name)).toEqual(["job.started"]);
      vi.advanceTimersByTime(1_000);
      expect(service.queued().map((e) => e.name)).toEqual(["job.started", "workspace.size"]);
      // Turned off again before the batch went: it is dropped, not kept for later.
      config.values.telemetry = false;
      await service.stop();
      expect(service.queued()).toHaveLength(0);
      expect(fake?.state.telemetry).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps running when the organization's details can't be read", async () => {
    const log = vi.fn();
    const { config, fake } = await setup();
    const service = new TelemetryService({
      config,
      addon: fakeAddonClient(fake),
      dataDir: dirs[0] as string,
      build: { version: "1.2.3", edition: "community", os: "linux", arch: "x64" },
      facts: () => {
        throw new Error("no such table");
      },
      log,
    });
    expect(() => service.start()).not.toThrow();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("no such table"));
    await service.stop();
  });

  it("says where batches would go and whether they would be linked, even while off", async () => {
    const off = { TURNPANEL_TELEMETRY: "off" };
    const describe_ = async (o: Parameters<typeof setup>[0], accountLinked: boolean) => {
      const { config, fake } = await setup(o);
      return new TelemetryService({
        config,
        addon: fakeAddonClient(fake),
        dataDir: dirs.at(-1) as string,
        build: { version: "1.2.3", edition: "community", os: "linux", arch: "x64" },
        accountLinked: () => accountLinked,
      }).envelope();
    };
    expect(await describe_({ env: off }, false)).toMatchObject({
      destination: "turnpanel",
      accountLinked: false,
    });
    expect(await describe_({ env: off }, true)).toMatchObject({
      destination: "turnpanel",
      accountLinked: true,
    });
    expect(await describe_({ env: off, addon: false }, true)).toMatchObject({
      destination: "none",
      accountLinked: false,
    });
    // A deployment's own collector never gets the account token, so nothing there is linked.
    const own = { ...off, TURNPANEL_TELEMETRY_COLLECTOR: "http://127.0.0.1:9/events" };
    expect(await describe_({ env: own }, true)).toMatchObject({
      destination: "collector",
      accountLinked: false,
    });
  });
});

/** The organization's stored choice, changed as another node or the settings page would change it. */
function stored() {
  const state = { allowed: true, marker: "first" };
  let changes = 0;
  return {
    consent: () => ({ ...state }),
    set(allowed: boolean) {
      state.allowed = allowed;
      state.marker = `change-${++changes}`;
    },
  };
}

const names = (events: readonly { name: string }[]) => events.map((e) => e.name);
const sent = (fake: FakeAddon | undefined) =>
  fake?.state.telemetry.flatMap((t) => names(t.batch.events)) ?? [];

describe("turning telemetry off drops what is waiting", () => {
  it("sends none of it when turned on again before anything else happened", async () => {
    const choice = stored();
    const { service, fake } = await setup({ consent: choice.consent });
    service.emit("space.created");
    choice.set(false);
    choice.set(true);
    await service.flush();
    expect(sent(fake)).toEqual([]);
    service.emit("job.started");
    await service.flush();
    expect(sent(fake)).toEqual(["job.started"]);
  });

  it("drops it at once when told the setting changed here", async () => {
    const { service, config } = await setup();
    service.emit("space.created");
    config.values.telemetry = false;
    service.consentChanged();
    expect(service.queued()).toHaveLength(0);
    config.values.telemetry = true;
    service.consentChanged();
    expect(service.queued()).toHaveLength(0);
  });

  it("obeys a change made through another node, though this one is still configured on", async () => {
    const choice = stored();
    const facts = vi.fn(() => [{ name: "workspace.size", props: {} }]);
    const { service, fake, config } = await setup({ consent: choice.consent, facts });
    service.emit("space.created");
    choice.set(false);
    expect(config.values.telemetry).toBe(true);
    await service.flush();
    service.start();
    service.emit("job.started");
    expect(facts).not.toHaveBeenCalled();
    expect(service.queued()).toHaveLength(0);
    await service.stop();
    expect(sent(fake)).toEqual([]);
  });

  it("sends no further batch once turned off while one is on its way, even if turned on again", async () => {
    const choice = stored();
    const batches: string[][] = [];
    let service: TelemetryService | undefined;
    const collector: typeof fetch = async (_url, init) => {
      batches.push(names(JSON.parse(String(init?.body)).events));
      if (batches.length === 1) {
        choice.set(false);
        choice.set(true);
        // Something that happens after it was turned on again must not be lost with the old queue.
        service?.emit("job.started");
      }
      return new Response("{}");
    };
    ({ service } = await setup({
      consent: choice.consent,
      fetch: collector,
      env: { TURNPANEL_TELEMETRY_COLLECTOR: "http://127.0.0.1:9/events" },
    }));
    for (let i = 0; i < 600; i++) service.emit("space.created");
    await service.flush();
    expect(batches).toHaveLength(1);
    expect(names(service.queued())).toEqual(["job.started"]);
    await service.flush();
    expect(batches[1]).toEqual(["job.started"]);
  });

  it("sends nothing when turned off while the account token is being read", async () => {
    const choice = stored();
    const { service, fake } = await setup({
      consent: choice.consent,
      accountToken: async () => {
        choice.set(false);
        return "device-token";
      },
    });
    service.emit("space.created");
    await service.flush();
    expect(sent(fake)).toEqual([]);
    expect(service.queued()).toHaveLength(0);
  });

  it("treats a choice it can't read as off", async () => {
    let broken = false;
    const { service, fake } = await setup({
      consent: () => {
        if (broken) throw new Error("the database is closed");
        return { allowed: true, marker: "first" };
      },
    });
    service.emit("space.created");
    broken = true;
    expect(() => service.emit("job.started")).not.toThrow();
    await service.flush();
    expect(sent(fake)).toEqual([]);
    expect(service.queued()).toHaveLength(0);
  });
});
