import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { findHarness, pinnedVersion } from "@turnpanel/api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { TelemetryBatch } from "./addon/protocol.js";
import { type OwnerServer, startOwnerServer } from "./testing/owner-server.js";

/**
 * Telemetry through a whole server (config-and-air-gap.md section 5): nothing while off, what goes after opting
 * in, the installed harnesses at the next start, and nothing again after opting out. The collector is on this
 * machine, so nothing here reaches the internet.
 */

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const received: { headers: IncomingHttpHeaders; batch: TelemetryBatch }[] = [];
let collector: Server;
let env: Record<string, string>;
const dataDir = mkdtempSync(join(tmpdir(), "tp-telemetry-e2e-"));
const secretKey = randomBytes(32);
let spaceId: string;

beforeAll(async () => {
  collector = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push({ headers: req.headers, batch: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      res.writeHead(200).end("{}");
    });
  });
  await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
  const { port } = collector.address() as AddressInfo;
  env = { TURNPANEL_TELEMETRY_COLLECTOR: `http://127.0.0.1:${port}/events` };
});

afterAll(async () => {
  await new Promise((resolve) => collector.close(resolve));
  rmSync(dataDir, { recursive: true, force: true });
});

/** One run of the server over the same data. Stopping it delivers whatever is queued. */
async function run(actions: (owner: OwnerServer) => Promise<void>): Promise<TelemetryBatch["events"]> {
  received.length = 0;
  const owner = await startOwnerServer({ env, dataDir, secretKey });
  try {
    await actions(owner);
  } finally {
    await owner.server.stop();
  }
  return received.flatMap((r) => r.batch.events);
}

const makeSpace = async (owner: OwnerServer, name: string) => {
  const made = await owner.tool<{ id: string }>("spaces.create", {
    name,
    runtime: "host",
    hostRisksAccepted: true,
  });
  expect(made.status).toBe(200);
  return made.body.id;
};

interface Preview {
  events: { name: string }[];
  onAction: { name: string }[];
  envelope: { destination: string; accountLinked: boolean };
}

describe("telemetry through the server", () => {
  it("is off on a new organization and sends nothing, whatever happens", async () => {
    const events = await run(async (owner) => {
      const settings = await owner.tool<{ telemetry: { enabled: boolean } }>("settings.get");
      expect(settings.body.telemetry.enabled).toBe(false);
      spaceId = await makeSpace(owner, "Field notes");
      expect((await owner.tool("onboarding.set", { step: "welcome", status: "done" })).status).toBe(200);
      // Looking at what would be sent sends nothing.
      const preview = await owner.tool<Preview>("settings.telemetryPreview");
      expect(preview.body.envelope).toMatchObject({ destination: "collector", accountLinked: false });
    });
    expect(events).toEqual([]);
    expect(received).toHaveLength(0);
  });

  it("sends only what follows once opted in, all of it named in the preview, with no account token", async () => {
    let preview: Preview | undefined;
    const events = await run(async (owner) => {
      expect((await owner.tool("settings.set", { telemetry: { enabled: true } })).status).toBe(200);
      await makeSpace(owner, "Roadmap");
      expect((await owner.tool("onboarding.set", { step: "invite", status: "skipped" })).status).toBe(200);
      preview = (await owner.tool<Preview>("settings.telemetryPreview")).body;
    });
    // The organization's details wait for the next start or daily report.
    expect(events.map((e) => e.name).sort()).toEqual(["onboarding.step", "space.created"]);
    const named = new Set([...(preview?.events ?? []), ...(preview?.onAction ?? [])].map((e) => e.name));
    expect(events.every((e) => named.has(e.name))).toBe(true);
    expect(received.every((r) => !("x-turnpanel-device" in r.headers))).toBe(true);
    expect(JSON.stringify(received.map((r) => r.batch))).not.toMatch(/Roadmap|Field notes|example\.org/);
  });

  it("reports the harnesses installed in its spaces when it next starts", async () => {
    const file = join(dataDir, "spaces", spaceId, "space.db");
    expect(existsSync(file)).toBe(true);
    // As harnesses.install records it, at the pinned version so nothing is fetched to update it.
    const codex = findHarness("codex");
    const db = new DatabaseSync(file);
    db.prepare("insert into harness_installs (harness, version, installed_at) values (?, ?, ?)").run(
      "codex",
      (codex && pinnedVersion(codex)) ?? "",
      new Date().toISOString(),
    );
    db.close();

    const events = await run(async () => {});
    expect(events.map((e) => e.name).sort()).toEqual([
      "workspace.harnesses",
      "workspace.size",
      "workspace.started",
    ]);
    expect(events.find((e) => e.name === "workspace.harnesses")?.props).toEqual({ kinds: ["pi", "codex"] });
  });

  it("never sends what was waiting when turned off, even if turned on again at once", async () => {
    const events = await run(async (owner) => {
      // This start queued the organization's details, and these two follow them.
      await makeSpace(owner, "Drafts");
      expect((await owner.tool("onboarding.set", { step: "email", status: "done" })).status).toBe(200);
      expect((await owner.tool("settings.set", { telemetry: { enabled: false } })).status).toBe(200);
      expect((await owner.tool("settings.set", { telemetry: { enabled: true } })).status).toBe(200);
      expect((await owner.tool("onboarding.set", { step: "models", status: "skipped" })).status).toBe(200);
    });
    // Only what happened after it was turned on again.
    expect(events.map((e) => [e.name, e.props])).toEqual([
      ["onboarding.step", { step: "models", outcome: "skipped" }],
    ]);
  });

  it("sends nothing once opted out, including what was waiting", async () => {
    const events = await run(async (owner) => {
      // This start queued the organization's details; opting out before they go drops them.
      expect((await owner.tool("settings.set", { telemetry: { enabled: false } })).status).toBe(200);
      await makeSpace(owner, "Archive");
    });
    expect(events).toEqual([]);
  });
});
