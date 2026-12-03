import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig } from "@turnpanel/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildGuestBinary, findGo } from "./runtime/guest-test-binary.js";
import { HostProcessRuntime } from "./runtime/host-process-runtime.js";
import { type RunningServer, startServer } from "./server.js";
import { LineHarness } from "./testing/line-harness.js";
import { ownProxyPort } from "./testing/proxy-env.js";

const go = findGo();
const echo = new LineHarness("pi", ["cat"]);
let server: RunningServer;
let dataDir = "";
let cookie = "";

interface Reply {
  id: string;
  status: string;
  job: { status: string };
  events: { kind: string; data: { text: string } }[];
}

async function call(path: string, body: unknown): Promise<{ status: number; body: Reply }> {
  const res = await fetch(`${server.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.url, cookie },
    body: JSON.stringify(body),
  });
  if (!cookie) cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  return { status: res.status, body: (await res.json()) as Reply };
}

const waitFor = async (check: () => Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timed out");
};

describe.skipIf(!go)("a regular space on the host-process runtime", () => {
  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "tp-rt-e2e-"));
    const runtime = new HostProcessRuntime({
      baseDir: join(dataDir, "runtime"),
      guestBinary: buildGuestBinary(go as string, mkdtempSync(join(tmpdir(), "tp-guest-bin-"))),
    });
    server = await startServer({
      config: loadServerConfig({
        env: { TURNPANEL_DATA_DIR: dataDir, ...ownProxyPort },
        platform: "darwin",
        home: dataDir,
      }),
      secretKey: randomBytes(32),
      listen: "127.0.0.1:0",
      runtime,
      adapters: () => new Map([["pi", echo]]),
      log: () => {},
    });
    await call("/api/v1/setup", {
      name: "Sam Rivera",
      email: "sam@example.org",
      password: "lantern-orchard-91-kettle",
    });
    await call("/api/auth/sign-in/email", {
      email: "sam@example.org",
      password: "lantern-orchard-91-kettle",
    });
  }, 120_000);

  afterAll(async () => {
    await server?.stop();
  });

  it("creates a space, starts its guest agent and runs a job's process in it", async () => {
    const created = await call("/api/v1/tools/spaces.create", { name: "Field notes" });
    expect(created.status).toBe(200);
    const spaceId = created.body.id as string;
    await waitFor(
      async () => (await call(`/api/v1/spaces/${spaceId}/tools/spaces.get`, {})).body.status === "running",
    );

    const job = await call(`/api/v1/spaces/${spaceId}/tools/jobs.start`, {
      message: { text: "hello from the host" },
    });
    expect(job.status).toBe(200);
    const jobId = job.body.id as string;
    await waitFor(
      async () =>
        (await call(`/api/v1/spaces/${spaceId}/tools/jobs.get`, { jobId })).body.job.status === "idle",
    );
    const { body } = await call(`/api/v1/spaces/${spaceId}/tools/jobs.get`, { jobId });
    const answer = body.events.find((e) => e.kind === "message.assistant");
    expect(answer?.data.text).toBe("hello from the host");
    expect(echo.launches.at(-1)?.env.TURNPANEL_URL).toBe("http://turnpanel.internal");
  }, 30_000);

  // The program is a #!/bin/sh script, which a Windows host cannot run.
  it.skipIf(process.platform === "win32")(
    "runs an automation's bin program in the space and keeps its output",
    async () => {
      const created = await call("/api/v1/tools/spaces.create", { name: "Automations" });
      const spaceId = created.body.id as string;
      await waitFor(
        async () => (await call(`/api/v1/spaces/${spaceId}/tools/spaces.get`, {})).body.status === "running",
      );
      // This test exercises program execution, independently of the startup-delay policy.
      expect(
        (
          await call(`/api/v1/spaces/${spaceId}/tools/space.settings.set`, {
            automationStartupGraceSeconds: 0,
          })
        ).status,
      ).toBe(200);
      const bin = join(dataDir, "spaces", spaceId, "folder", "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "greet"), '#!/bin/sh\necho "hello from $1"\n');
      chmodSync(join(bin, "greet"), 0o755);

      const made = (await call(`/api/v1/spaces/${spaceId}/tools/automations.create`, {
        file: "greet",
        definition: { name: "Greet", action: { type: "program", program: "greet", args: ["the space"] } },
      })) as unknown as { status: number; body: { id: string } };
      expect(made.status).toBe(200);
      const id = made.body.id;
      const ran = await call(`/api/v1/spaces/${spaceId}/tools/automations.run`, { id });
      expect(ran.status).toBe(200);

      interface Runs {
        items: { status: string; outputTail: string | null }[];
      }
      const runs = async () =>
        (await call(`/api/v1/spaces/${spaceId}/tools/automations.runs`, {
          id,
          includeOutput: true,
        })) as unknown as {
          body: Runs;
        };
      await waitFor(async () => (await runs()).body.items[0]?.status === "succeeded", 25_000).catch(
        async (e) => {
          throw new Error(`${e.message}: ${JSON.stringify((await runs()).body)}`);
        },
      );
      expect((await runs()).body.items[0]?.outputTail).toContain("hello from the space");
    },
    30_000,
  );
});
