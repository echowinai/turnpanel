// A stand-in for llama-server in router mode, for tests: the same control endpoints (`/models`,
// `/models/load`, `/models/unload`) and OpenAI-style answers, with no model behind them.
// Models are the folders in --models-dir; a folder holding a file called FAIL fails to load.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const dir = flag("--models-dir", ".");
const presetPath = flag("--models-preset", "");
const port = Number(flag("--port", "0"));
const loadMs = Number(flag("--fake-load-ms", "30"));
const crashAfterMs = Number(flag("--fake-crash-after-ms", "0"));

const state = new Map();
const log = [];

function scan() {
  return readdirSync(dir).filter((n) => statSync(join(dir, n)).isDirectory());
}

function preset(name) {
  if (!presetPath) return {};
  let text = "";
  try {
    text = readFileSync(presetPath, "utf8");
  } catch {
    return {};
  }
  const out = {};
  let section = "";
  for (const line of text.split("\n")) {
    const m = /^\[(.+)\]$/.exec(line.trim());
    if (m) section = m[1];
    else if (section === name && line.includes("=")) {
      const [k, v] = line.split("=").map((s) => s.trim());
      out[k] = v;
    }
  }
  return out;
}

function vector(text) {
  const v = new Array(384).fill(0);
  for (let i = 0; i < text.length; i++) v[(text.charCodeAt(i) * 31 + i) % 384] += 1;
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (url.pathname === "/health") return json(res, 200, { status: "ok" });
    if (url.pathname === "/__log") return json(res, 200, log);
    if (url.pathname === "/models" && req.method === "GET") {
      const data = scan().map((id) => ({
        id,
        status: {
          value: state.get(id) ?? "unloaded",
          ...(state.get(id) === "failed" ? { exit_code: 1 } : {}),
        },
        args: preset(id),
      }));
      return json(res, 200, { data, object: "list" });
    }
    if (url.pathname === "/models/load" && req.method === "POST") {
      const { model } = await readBody(req);
      if (!scan().includes(model)) return json(res, 404, { error: { message: "File Not Found" } });
      log.push(`load ${model}`);
      state.set(model, "loading");
      setTimeout(() => {
        let fails = false;
        try {
          fails = readdirSync(join(dir, model)).includes("FAIL");
        } catch {}
        state.set(model, fails ? "failed" : "loaded");
      }, loadMs);
      return json(res, 200, { success: true });
    }
    if (url.pathname === "/models/unload" && req.method === "POST") {
      const { model } = await readBody(req);
      log.push(`unload ${model}`);
      state.set(model, "unloaded");
      return json(res, 200, { success: true });
    }
    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
      const body = await readBody(req);
      if (state.get(body.model) !== "loaded")
        return json(res, 400, { error: { message: `model ${body.model} is not loaded` } });
      log.push(`chat ${body.model}`);
      const last = body.messages?.[body.messages.length - 1]?.content ?? "";
      const content = `echo ${body.model}: ${typeof last === "string" ? last : JSON.stringify(last)}`;
      const usage = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 };
      if (!body.stream) {
        return json(res, 200, {
          id: "chatcmpl-fake",
          object: "chat.completion",
          model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage,
        });
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const word of content.split(" ")) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `${word} ` } }] })}\n\n`);
      }
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      return res.end();
    }
    if (url.pathname === "/v1/embeddings" && req.method === "POST") {
      const body = await readBody(req);
      if (state.get(body.model) !== "loaded")
        return json(res, 400, { error: { message: `model ${body.model} is not loaded` } });
      log.push(`embed ${body.model}`);
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return json(res, 200, {
        object: "list",
        model: body.model,
        data: inputs.map((t, index) => ({ object: "embedding", index, embedding: vector(String(t)) })),
        usage: { prompt_tokens: inputs.length, total_tokens: inputs.length },
      });
    }
    json(res, 404, { error: { message: "not found" } });
  } catch (err) {
    json(res, 500, { error: { message: String(err) } });
  }
});

server.listen(port, "127.0.0.1");
if (crashAfterMs > 0) setTimeout(() => process.exit(3), crashAfterMs);
process.on("SIGTERM", () => process.exit(0));
