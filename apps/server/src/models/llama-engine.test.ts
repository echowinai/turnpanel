import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LlamaServerEngine, presetText } from "./llama-engine.js";

const FAKE = join(import.meta.dirname, "testing", "fake-llama-server.mjs");

let dir: string;
let engines: LlamaServerEngine[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-engine-"));
  engines = [];
});
afterEach(async () => {
  await Promise.all(engines.map((e) => e.stop()));
  rmSync(dir, { recursive: true, force: true });
});

function addModel(name: string, files: string[] = ["m.gguf"]) {
  mkdirSync(join(dir, "models", name), { recursive: true });
  for (const f of files) writeFileSync(join(dir, "models", name, f), "x");
}

function engine(extra: string[] = [], o: Partial<ConstructorParameters<typeof LlamaServerEngine>[0]> = {}) {
  const e = new LlamaServerEngine({
    binary: process.execPath,
    binaryArgs: [FAKE, ...extra],
    modelsDir: join(dir, "models"),
    presetPath: join(dir, "models", "router.ini"),
    env: {},
    restartDelaysMs: [50, 50],
    ...o,
  });
  engines.push(e);
  return e;
}

describe("the llama.cpp engine", () => {
  it("starts llama-server in router mode with the flags the manager relies on", async () => {
    const calls: { command: string; args: string[]; env: Record<string, string | undefined> }[] = [];
    const e = engine([], {
      spawn: (command, args, options) => {
        calls.push({ command, args, env: (options.env ?? {}) as Record<string, string | undefined> });
        return spawn(command, args, options) as ChildProcess;
      },
      env: { PATH: "/usr/bin" },
    });
    await e.start();
    const args = calls[0]?.args ?? [];
    expect(args).toEqual(
      expect.arrayContaining([
        "--models-dir",
        join(dir, "models"),
        "--models-preset",
        join(dir, "models", "router.ini"),
        "--models-max",
        "0",
        "--no-models-autoload",
        "--host",
        "127.0.0.1",
      ]),
    );
    // No -m: that is what makes llama-server a router.
    expect(args).not.toContain("-m");
    expect(args).not.toContain("--model");
    // The key goes in the environment, not on the command line where ps would show it.
    expect(calls[0]?.env.LLAMA_API_KEY).toMatch(/.{20,}/);
    expect(args.join(" ")).not.toContain(calls[0]?.env.LLAMA_API_KEY ?? "never");
    expect(calls[0]?.env.PATH).toBe("/usr/bin");
  });

  it("writes the preset with each model's context and embedding mode", async () => {
    const text = presetText(
      [
        { name: "chat", contextLength: 8192, embedding: false },
        { name: "mini", contextLength: 512, embedding: true },
      ],
      999,
    );
    expect(text).toBe(
      "version = 1\n\n[*]\nn-gpu-layers = 999\n\n[chat]\nctx-size = 8192\n\n[mini]\nctx-size = 512\nembeddings = true\n",
    );
  });

  it("learns about new models, loads and unloads them, and answers requests", async () => {
    addModel("chat");
    const e = engine();
    await e.start();
    await e.configure([{ name: "chat", contextLength: 4096, embedding: false }]);
    expect(readFileSync(join(dir, "models", "router.ini"), "utf8")).toContain("[chat]");
    expect(await e.status()).toEqual([{ name: "chat", state: "unloaded" }]);

    await e.load("chat");
    await expect.poll(async () => (await e.status())[0]?.state).toBe("loaded");

    const res = await e.request(
      "/v1/chat/completions",
      JSON.stringify({ model: "chat", messages: [{ role: "user", content: "hi" }] }),
    );
    expect(
      ((await res.json()) as { choices: { message: { content: string } }[] }).choices[0]?.message.content,
    ).toBe("echo chat: hi");

    await e.unload("chat");
    expect((await e.status())[0]?.state).toBe("unloaded");
  });

  it("reports a load that failed", async () => {
    addModel("broken", ["m.gguf", "FAIL"]);
    const e = engine();
    await e.start();
    await e.configure([{ name: "broken", contextLength: 4096, embedding: false }]);
    await e.load("broken");
    await expect.poll(async () => (await e.status())[0]?.state).toBe("failed");
    expect((await e.status())[0]?.error).toMatch(/couldn't load/);
  });

  it("explains a binary that won't start, with what it said", async () => {
    const broken = join(dir, "broken.mjs");
    writeFileSync(broken, 'console.error("dlopen failed: libmetal missing"); process.exit(1);');
    const e = engine([], { binaryArgs: [broken], readyTimeoutMs: 5000 });
    await expect(e.start()).rejects.toThrow(/exited with code 1.*libmetal missing/);
  });

  it("restarts after a crash and tells the manager the models are gone", async () => {
    addModel("chat");
    // The fake dies 400 ms after starting, once; the second process lives because it is given no crash flag.
    let launches = 0;
    const e = engine([], {
      spawn: (command, args, options) => {
        launches += 1;
        return spawn(
          command,
          launches === 1 ? [...args, "--fake-crash-after-ms", "400"] : args,
          options,
        ) as ChildProcess;
      },
    });
    const reasons: string[] = [];
    e.onExit((r) => reasons.push(r));
    await e.start();
    await expect.poll(() => reasons.length, { timeout: 5000 }).toBe(1);
    expect(reasons[0]).toMatch(/exited with code 3/);
    await expect.poll(() => e.ready, { timeout: 5000 }).toBe(true);
    expect(launches).toBe(2);
  });

  it("stops trying after too many crashes", async () => {
    let launches = 0;
    const e = engine([], {
      restartDelaysMs: [20],
      spawn: (command, args, options) => {
        launches += 1;
        return spawn(command, [...args, "--fake-crash-after-ms", "300"], options) as ChildProcess;
      },
    });
    await e.start();
    await expect.poll(() => launches, { timeout: 5000 }).toBe(2);
    await new Promise((r) => setTimeout(r, 800));
    expect(launches).toBe(2);
    expect(e.ready).toBe(false);
  });

  it("refuses control calls while it isn't running, with what to do", async () => {
    const e = engine();
    await expect(e.load("chat")).rejects.toThrow(/isn't running/);
  });
});
