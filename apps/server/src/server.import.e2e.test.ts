import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { copyFixtureInstall, snapshotTree } from "./import-v1/test-kit.js";
import { buildGuestBinary, findGo } from "./runtime/guest-test-binary.js";
import { HostProcessRuntime } from "./runtime/host-process-runtime.js";
import { FakeHarness } from "./testing/fake-harness.js";
import { type OwnerServer, startOwnerServer, waitFor } from "./testing/owner-server.js";

/**
 * The first-start importer through a whole server (v1-migration.md): the owner finishes setup, starts the
 * import from the wizard, watches it on the stream, and an imported person signs in with their password link.
 */

vi.setConfig({ testTimeout: 90_000 });

const go = findGo();
let owner: OwnerServer;
const v1 = copyFixtureInstall();
const before = snapshotTree(v1.dir);

interface Status {
  state: string;
  error: string | null;
  steps: { id: string; status: string }[];
}
interface Report {
  complete: boolean;
  moved: Record<string, number>;
  needsPassword: { email: string; link: string | null }[];
  invitations: { email: string }[];
  verification: { ok: boolean; v1Untouched: boolean };
}

describe.skipIf(!go)("importing a v1 install", () => {
  beforeAll(async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "tp-import-e2e-"));
    const runtime = new HostProcessRuntime({
      baseDir: join(dataDir, "runtime"),
      guestBinary: buildGuestBinary(go as string, mkdtempSync(join(tmpdir(), "tp-guest-bin-"))),
    });
    owner = await startOwnerServer({
      dataDir,
      server: {
        runtime,
        adapters: () => new Map([["pi", new FakeHarness("pi")]]),
        v1: {
          platform: "linux",
          home: v1.home,
          appData: undefined,
          xdgConfigHome: undefined,
          appDataOverride: v1.appData,
          agentsRootOverride: undefined,
        },
      },
    });
  }, 120_000);

  afterAll(async () => {
    await owner?.server.stop();
  });

  it("finds the v1 install and says what it would bring over, changing nothing", async () => {
    const found = await owner.tool<{
      found: boolean;
      alreadyImported: boolean;
      summary: { spaces: number; people: number; conversations: number };
    }>("import.detect");
    expect(found.status).toBe(200);
    expect(found.body).toMatchObject({ found: true, alreadyImported: false });
    expect(found.body.summary.spaces).toBeGreaterThan(0);
    expect(found.body.summary.conversations).toBeGreaterThan(0);
  });

  it("imports with progress on the stream, and leaves v1's folders untouched", async () => {
    const ws = new WebSocket(`${owner.server.url.replace("http", "ws")}/api/v1/stream`, {
      headers: { cookie: owner.cookie(), origin: owner.server.url },
    });
    const events: { state: string; step: { id: string; status: string } }[] = [];
    await new Promise<void>((r) => ws.on("open", () => r()));
    ws.on("message", (d) => {
      const frame = JSON.parse(d.toString()) as {
        op: string;
        event?: { state: string; step: { id: string; status: string } };
      };
      if (frame.op === "event" && frame.event) events.push(frame.event);
    });
    ws.send(JSON.stringify({ op: "sub", id: "imp", topic: "workspace:import" }));
    await new Promise((r) => setTimeout(r, 100));

    const started = await owner.tool<Status>("import.start", {});
    expect(started.status).toBe(200);
    await waitFor(
      async () => (await owner.tool<Status>("import.status")).body.state === "complete",
      80_000,
      "the import to finish",
    );
    const status = (await owner.tool<Status>("import.status")).body;
    expect(status.error).toBeNull();
    expect(status.steps.every((s) => s.status === "done" || s.status === "skipped")).toBe(true);
    await waitFor(
      () => events.some((e) => e.step.id === "finish" && e.step.status === "done"),
      5000,
      "the last progress event",
    );
    expect(events.some((e) => e.step.id === "people")).toBe(true);
    ws.close();

    expect(snapshotTree(v1.dir)).toEqual(before);
    // Once imported, the wizard isn't offered the import again.
    const again = await owner.tool<{ alreadyImported: boolean }>("import.detect");
    expect(again.body.alreadyImported).toBe(true);
    expect((await owner.tool("import.start", {})).status).toBe(409);
  });

  it("reports what moved, who needs a password and that v1 was not changed", async () => {
    const report = (await owner.tool<Report>("import.report")).body;
    expect(report.complete).toBe(true);
    expect(report.moved.spaces).toBeGreaterThan(0);
    expect(report.verification).toMatchObject({ ok: true, v1Untouched: true });
    expect(report.needsPassword.map((p) => p.email)).toContain("priya@example.org");
    expect(report.invitations.map((i) => i.email)).toEqual(["quinn@example.org"]);
  });

  it("lets an imported person sign in with their password link, once, and see their spaces and jobs", async () => {
    const report = (await owner.tool<Report>("import.report")).body;
    const link = report.needsPassword.find((p) => p.email === "priya@example.org")?.link;
    expect(link).toMatch(/\/password-link\?token=/);
    const token = new URL(link as string).searchParams.get("token");

    const weak = await owner.api<{ message: string }>("/api/v1/password-link", { token, password: "short" });
    expect(weak.status).toBe(400);
    const forged = await owner.api<{ message: string }>("/api/v1/password-link", {
      token: `${token}x`,
      password: "marigold-harbour-77-lamp",
    });
    expect(forged.status).toBe(403);

    const set = await owner.api<{ personId: string }>("/api/v1/password-link", {
      token,
      password: "marigold-harbour-77-lamp",
    });
    expect(set.status).toBe(200);
    // Used up: the same link no longer works.
    const reused = await owner.api("/api/v1/password-link", { token, password: "another-long-passphrase-9" });
    expect(reused.status).toBe(403);

    const signedIn = await owner.api("/api/auth/sign-in/email", {
      email: "priya@example.org",
      password: "marigold-harbour-77-lamp",
    });
    expect(signedIn.status).toBe(200);
    const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const asPriya = async <T>(name: string, input: unknown = {}, space?: string) =>
      (await (
        await fetch(
          `${owner.server.url}${space ? `/api/v1/spaces/${space}/tools/${name}` : `/api/v1/tools/${name}`}`,
          {
            method: "POST",
            headers: { "content-type": "application/json", origin: owner.server.url, cookie },
            body: JSON.stringify(input),
          },
        )
      ).json()) as T;
    const spaces = await asPriya<{ items: { id: string; name: string }[] }>("spaces.list");
    const garden = spaces.items.find((s) => s.name === "Garden");
    expect(garden).toBeDefined();
    const jobs = await asPriya<{ items: { id: string; title: string }[] }>("jobs.list", {}, garden?.id);
    expect(jobs.items.length).toBeGreaterThan(0);
    const job = await asPriya<{ events: { kind: string }[] }>(
      "jobs.get",
      { jobId: jobs.items[0]?.id },
      garden?.id,
    );
    expect(job.events.some((e) => e.kind === "message.user")).toBe(true);
    expect(existsSync(v1.home)).toBe(true);
  });
});
