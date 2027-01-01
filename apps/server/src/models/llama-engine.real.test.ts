import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig } from "@turnpanel/config";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LlamaServerEngine } from "./llama-engine.js";

// Checks the router flags against a real llama-server when the machine has one. Nothing is loaded:
// the files are placeholders, so this only proves the router starts, finds model folders and takes control calls.
// TURNPANEL_LLAMA_SERVER_BINARY (the server's own setting, read through packages/config) points it at the build
// TurnPanel ships (a staged bin/llama-server), which is what must pass.
const BINARY = [
  loadServerConfig().values.llamaServerBinary ?? "",
  "/opt/homebrew/bin/llama-server",
  "/usr/local/bin/llama-server",
  "/usr/bin/llama-server",
].find((p) => p !== "" && existsSync(p));

let dir: string;
let engine: LlamaServerEngine | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-real-engine-"));
});
afterEach(async () => {
  await engine?.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!BINARY)("the real llama-server", () => {
  it("starts as a router, finds model folders after a reload, and refuses to autoload", async () => {
    engine = new LlamaServerEngine({
      binary: BINARY as string,
      modelsDir: join(dir, "models"),
      presetPath: join(dir, "models", "router.ini"),
      env: { HOME: dir, LLAMA_CACHE: join(dir, "cache") },
      readyTimeoutMs: 30_000,
    });
    await engine.start();
    expect(await engine.status()).toEqual([]);

    mkdirSync(join(dir, "models", "placeholder"), { recursive: true });
    writeFileSync(join(dir, "models", "placeholder", "placeholder.gguf"), "not a model");
    await engine.configure([{ name: "placeholder", contextLength: 2048, embedding: false }]);
    expect(await engine.status()).toEqual([{ name: "placeholder", state: "unloaded" }]);

    const res = await engine.request(
      "/v1/chat/completions",
      JSON.stringify({ model: "placeholder", messages: [] }),
    );
    expect(res.ok).toBe(false);
  }, 60_000);
});
