import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadHostEnvironment, loadServerConfig } from "@turnpanel/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "./server.js";
import { ownProxyPort } from "./testing/proxy-env.js";

/**
 * The real pi binary in the Super Space, reaching a fake OpenAI-compatible provider through TurnPanel's own
 * model endpoint: the adapter, the internal listener, the models gateway, provider keys and instructions
 * in the job's context, all in one pass.
 */

const piCli = fileURLToPath(
  new URL("../node_modules/@earendil-works/pi-coding-agent/dist/cli.js", import.meta.url),
);
function piProblem(): string | undefined {
  if (!existsSync(piCli)) return `pi isn't installed at ${piCli}`;
  try {
    execFileSync(process.execPath, [piCli, "--version"], {
      timeout: 20_000,
      killSignal: "SIGKILL",
      stdio: "pipe",
    });
  } catch (err) {
    return `pi can't start: ${err instanceof Error ? err.message : String(err)}`;
  }
  return undefined;
}
const problem = piProblem();
if (problem) console.warn(`Skipping the pi end-to-end test: ${problem}`);

const PROVIDER_KEY = "sk-fake-provider-key-123456";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const blue = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC";
const firstRequest = Promise.withResolvers<void>();
const finishFirst = Promise.withResolvers<void>();
const seen: { auth: string | undefined; model: string; system: string; messages: string }[] = [];
let fake: Server;
let fakeUrl = "";
let server: RunningServer;
let dataDir = "";
let cookie = "";

async function call(path: string, body: unknown) {
  const res = await fetch(`${server.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.url, cookie },
    body: JSON.stringify(body),
  });
  if (!cookie) cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe.skipIf(problem)("pi in the Super Space", () => {
  beforeAll(async () => {
    fake = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", async () => {
        if (!req.url?.endsWith("/chat/completions")) {
          res.setHeader("content-type", "application/json");
          res.end('{"data":[]}');
          return;
        }
        const body = JSON.parse(raw) as { model: string; messages: { role: string; content: unknown }[] };
        const text = (c: unknown) => (typeof c === "string" ? c : JSON.stringify(c));
        seen.push({
          messages: JSON.stringify(body.messages),
          auth: req.headers.authorization,
          model: body.model,
          system: body.messages
            .filter((m) => m.role === "system" || m.role === "developer")
            .map((m) => text(m.content))
            .join("\n"),
        });
        if (
          body.messages.some((m) => text(m.content).includes("Say hello")) &&
          seen.filter((s) => s.system).length === 1
        ) {
          firstRequest.resolve();
          await finishFirst.promise;
        }
        const base = { id: "c1", object: "chat.completion.chunk", created: 1, model: body.model };
        res.setHeader("content-type", "text/event-stream");
        for (const choice of [
          { index: 0, delta: { role: "assistant", content: "Hello " } },
          { index: 0, delta: { content: "from the fake model." } },
          { index: 0, delta: {}, finish_reason: "stop" },
        ]) {
          res.write(`data: ${JSON.stringify({ ...base, choices: [choice] })}\n\n`);
        }
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;

    dataDir = mkdtempSync(join(tmpdir(), "tp-pi-e2e-"));
    server = await startServer({
      config: loadServerConfig({
        env: { TURNPANEL_DATA_DIR: dataDir, ...ownProxyPort },
        platform: "darwin",
        home: dataDir,
      }),
      hostEnv: loadHostEnvironment(),
      secretKey: randomBytes(32),
      listen: "127.0.0.1:0",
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
    // Instructions in the space folder reach the model through pi's TurnPanel extension.
    const folder = join(dataDir, "super", server.nodeId, "folder");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "AGENTS.md"), "Always answer in haiku.\n");
  }, 60_000);

  afterAll(async () => {
    finishFirst.resolve();
    await server?.stop();
    await new Promise<void>((resolve) => {
      fake?.closeAllConnections();
      fake?.close(() => resolve());
    });
  });

  it("answers from the provider's model, with the provider key and the space's instructions", async () => {
    const added = await call("/api/v1/tools/providers.set", {
      name: "fakeai",
      kind: "openai_compatible",
      baseUrl: `${fakeUrl}/v1`,
      apiKey: PROVIDER_KEY,
      models: [{ id: "fake-model", vision: true }],
    });
    expect(added.status).toBe(200);
    expect(JSON.stringify(added.body)).not.toContain(PROVIDER_KEY);

    const space = server.superSpaceId;
    const path = "/space/.jobs/uploads/test/image.png";
    const folder = join(dataDir, "super", server.nodeId, "folder", ".jobs/uploads/test");
    mkdirSync(folder, { recursive: true });
    const bytes = Buffer.from(png, "base64");
    writeFileSync(join(folder, "image.png"), bytes);
    const started = await call(`/api/v1/spaces/${space}/tools/jobs.start`, {
      message: {
        text: "Say hello",
        attachments: [{ path, name: "image.png", bytes: bytes.length, mime: "image/png" }],
      },
      harness: "pi",
      model: "fakeai/fake-model",
      permissionMode: "auto",
    });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    const jobId = started.body.id as string;

    const sendImage = (text: string) =>
      call(`/api/v1/spaces/${space}/tools/jobs.send`, {
        jobId,
        message: { text, attachments: [{ path, mime: "image/png" }] },
      });
    writeFileSync(join(folder, "image.png"), Buffer.from(blue, "base64"));
    const queued = await sendImage("Check the queued image");
    expect(queued.body.delivered).toBe("queued");
    await firstRequest.promise;
    const steered = await sendImage("Check the steering image");
    expect(steered.body.delivered).toBe("steer");
    writeFileSync(join(folder, "image.png"), bytes);
    finishFirst.resolve();
    const deadline = Date.now() + 90_000;
    let events: { kind: string; data: { text?: string; outcome?: string } }[] = [];
    while (Date.now() < deadline) {
      const job = await call(`/api/v1/spaces/${space}/tools/jobs.get`, { jobId });
      events = job.body.events;
      if (events.filter((e) => e.kind === "turn.ended").length >= 2) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(events.find((e) => e.kind === "turn.ended")?.data.outcome).toBe("done");
    expect(events.find((e) => e.kind === "message.assistant")?.data.text).toContain(
      "Hello from the fake model.",
    );
    // The key went upstream from the server; pi only ever had the job token. pi's turn is the request with a
    // system prompt (the title suggestion after the turn has none).
    const turn = seen.find((s) => s.system);
    expect(turn?.auth).toBe(`Bearer ${PROVIDER_KEY}`);
    expect(turn?.messages).toContain(`data:image/png;base64,${png}`);
    for (const label of ["Check the queued image", "Check the steering image"]) {
      const messages = seen.flatMap((s) => JSON.parse(s.messages) as { role: string; content: unknown }[]);
      expect(
        messages.some(
          (m) =>
            m.role === "user" &&
            JSON.stringify(m.content).includes(label) &&
            JSON.stringify(m.content).includes(`data:image/png;base64,${blue}`),
        ),
      ).toBe(true);
    }
    expect(JSON.stringify(events)).not.toContain(png);
    expect(JSON.stringify(events)).not.toContain(blue);
    expect(turn?.model).toBe("fake-model");
    expect(turn?.system).toContain("Always answer in haiku.");
  }, 120_000);
});
