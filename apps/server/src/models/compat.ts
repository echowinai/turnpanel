import type { ProviderModel } from "./store.js";

/**
 * Smooths over what OpenAI-compatible servers do differently (models.md §1.1), so a harness that speaks OpenAI's
 * chat completions works with vLLM, llama.cpp, Ollama, LM Studio, TGI, SGLang and the gateways alike: the request
 * is fitted to the model's settings, and the answer is put back into the shape OpenAI clients read.
 */

export interface Usage {
  promptTokens: number;
  completionTokens: number;
}

type Json = Record<string, unknown>;
type Message = { role?: unknown; content?: unknown; [k: string]: unknown };

const isObj = (v: unknown): v is Json => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** A rough count for answers that report no usage: about four characters a token. */
export function estimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.max(1, Math.ceil(text.length / 4));
}

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((p) => (isObj(p) && typeof p.text === "string" ? p.text : "")).join("\n")
      : "";

/** What a request's prompt is likely to cost in tokens, from its messages and tools. */
export function estimatePrompt(body: Json): number {
  const messages = Array.isArray(body.messages) ? (body.messages as Message[]) : [];
  const text = messages.map((m) => textOf(m.content)).join("\n");
  const tools = body.tools ? JSON.stringify(body.tools) : "";
  return estimateTokens(text + tools) + messages.length * 4;
}

/** Fits an OpenAI-style chat request to what the model takes. Returns a new body. */
export function fitChatRequest(body: Json, model: ProviderModel): Json {
  const out: Json = { ...body };
  let messages = Array.isArray(body.messages)
    ? (body.messages as Message[]).map((m) => ({ ...m }))
    : undefined;
  if (messages) {
    // `developer` is OpenAI's newer name for `system`; few other servers know it.
    for (const m of messages) if (m.role === "developer") m.role = "system";
    if (!model.systemRole) {
      const system = messages.filter((m) => m.role === "system").map((m) => textOf(m.content));
      messages = messages.filter((m) => m.role !== "system");
      if (system.length > 0) {
        const preface = system.join("\n\n");
        const first = messages.findIndex((m) => m.role === "user");
        if (first === -1) messages.unshift({ role: "user", content: preface });
        else {
          const target = messages[first] as Message;
          target.content =
            typeof target.content === "string" || target.content === undefined
              ? `${preface}\n\n${(target.content as string | undefined) ?? ""}`
              : [{ type: "text", text: preface }, ...(target.content as unknown[])];
        }
      }
    }
    out.messages = messages;
  }

  // Reasoning, as this model takes it.
  const effort = body.reasoning_effort;
  delete out.reasoning_effort;
  if (model.reasoning && typeof effort === "string") {
    if (model.reasoningFormat === "reasoning_effort") out.reasoning_effort = effort;
    else if (model.reasoningFormat === "reasoning") out.reasoning = { effort };
  }
  if (!model.reasoning) delete out.reasoning;

  // Output limit: never more than the model can give.
  if (model.maxOutputTokens) {
    for (const k of ["max_tokens", "max_completion_tokens"] as const) {
      const v = out[k];
      if (typeof v === "number" && v > model.maxOutputTokens) out[k] = model.maxOutputTokens;
    }
  }
  if (!model.tools) {
    delete out.tools;
    delete out.tool_choice;
    delete out.parallel_tool_calls;
  }

  if (out.stream === true) {
    if (!model.streaming) {
      // Asked for whole and streamed on by TurnPanel (`streamFromCompletion`).
      out.stream = false;
      delete out.stream_options;
    } else {
      // Streamed answers carry usage only when asked.
      out.stream_options = { ...(isObj(out.stream_options) ? out.stream_options : {}), include_usage: true };
    }
  }
  return out;
}

/** Splits `<think>...</think>` out of text that arrives in pieces, so a tag cut between chunks is still found. */
export class ThinkSplitter {
  private inThink = false;
  private pending = "";

  push(text: string): { content: string; reasoning: string } {
    this.pending += text;
    let content = "";
    let reasoning = "";
    for (;;) {
      const tag = this.inThink ? "</think>" : "<think>";
      const at = this.pending.indexOf(tag);
      if (at !== -1) {
        if (this.inThink) reasoning += this.pending.slice(0, at);
        else content += this.pending.slice(0, at);
        this.pending = this.pending.slice(at + tag.length);
        this.inThink = !this.inThink;
        continue;
      }
      // Keep back what could be the start of a tag.
      let keep = 0;
      for (let n = Math.min(tag.length - 1, this.pending.length); n > 0; n--) {
        if (tag.startsWith(this.pending.slice(-n))) {
          keep = n;
          break;
        }
      }
      const out = this.pending.slice(0, this.pending.length - keep);
      this.pending = this.pending.slice(this.pending.length - keep);
      if (this.inThink) reasoning += out;
      else content += out;
      return { content, reasoning };
    }
  }

  flush(): { content: string; reasoning: string } {
    const rest = this.pending;
    this.pending = "";
    return this.inThink ? { content: "", reasoning: rest } : { content: rest, reasoning: "" };
  }
}

/** Splits think tags out of a whole message's text. */
function splitThink(text: string): { content: string; reasoning: string } {
  const s = new ThinkSplitter();
  const a = s.push(text);
  const b = s.flush();
  return { content: (a.content + b.content).trim(), reasoning: (a.reasoning + b.reasoning).trim() };
}

const argsText = (args: unknown): string =>
  typeof args === "string" ? args : args === undefined ? "" : JSON.stringify(args);

/** Puts a whole (not streamed) chat completion into OpenAI's shape: tool calls, reasoning and usage. */
export function fixCompletion(
  json: unknown,
  model: ProviderModel,
  prompt: number,
): { json: unknown; usage: Usage; estimated: boolean } {
  let completionText = "";
  if (isObj(json) && Array.isArray(json.choices)) {
    for (const choice of json.choices as Json[]) {
      const message = isObj(choice.message) ? choice.message : undefined;
      if (!message) continue;
      if (model.reasoningFormat === "think_tags" && typeof message.content === "string") {
        const { content, reasoning } = splitThink(message.content);
        message.content = content;
        if (reasoning) message.reasoning_content = reasoning;
      }
      if (isObj(message.function_call) && !message.tool_calls) {
        message.tool_calls = [
          {
            id: "call_0",
            type: "function",
            function: {
              name: message.function_call.name,
              arguments: argsText(message.function_call.arguments),
            },
          },
        ];
        delete message.function_call;
        if (choice.finish_reason === "function_call") choice.finish_reason = "tool_calls";
      }
      if (Array.isArray(message.tool_calls)) {
        message.tool_calls = (message.tool_calls as Json[]).map((c, i) => {
          const fn = isObj(c.function) ? c.function : {};
          return {
            ...c,
            id: typeof c.id === "string" && c.id ? c.id : `call_${i}`,
            type: "function",
            function: { ...fn, arguments: argsText(fn.arguments) },
          };
        });
        if ((message.tool_calls as unknown[]).length > 0 && choice.finish_reason === "stop")
          choice.finish_reason = "tool_calls";
      }
      completionText +=
        textOf(message.content) +
        (typeof message.reasoning_content === "string" ? message.reasoning_content : "") +
        (Array.isArray(message.tool_calls) ? JSON.stringify(message.tool_calls) : "");
    }
  }
  const reported = usageOf(json);
  if (reported) return { json, usage: reported, estimated: false };
  return {
    json,
    usage: { promptTokens: prompt, completionTokens: estimateTokens(completionText) },
    estimated: true,
  };
}

/** Reads OpenAI chat usage, or the Responses API's (`input_tokens`), from one JSON document. */
export function usageOf(json: unknown): Usage | undefined {
  if (!isObj(json)) return undefined;
  const u = (
    isObj(json.usage)
      ? json.usage
      : isObj(json.response) && isObj(json.response.usage)
        ? json.response.usage
        : undefined
  ) as Json | undefined;
  if (!u) return undefined;
  if (typeof u.prompt_tokens === "number" && typeof u.completion_tokens === "number")
    return { promptTokens: u.prompt_tokens, completionTokens: u.completion_tokens };
  if (typeof u.input_tokens === "number" && typeof u.output_tokens === "number")
    return { promptTokens: u.input_tokens, completionTokens: u.output_tokens };
  return undefined;
}

const sse = (json: unknown) => `data: ${JSON.stringify(json)}\n\n`;

/**
 * Turns a whole chat completion into an event stream, for a model whose server can't stream: one chunk with the
 * message, one with the finish reason and usage, then `[DONE]`.
 */
export function streamFromCompletion(json: unknown): string {
  const j = isObj(json) ? json : {};
  const base = {
    id: typeof j.id === "string" ? j.id : "chatcmpl-turnpanel",
    object: "chat.completion.chunk",
    created: typeof j.created === "number" ? j.created : Math.floor(Date.now() / 1000),
    model: j.model,
  };
  let out = "";
  const choices = Array.isArray(j.choices) ? (j.choices as Json[]) : [];
  for (const [i, choice] of choices.entries()) {
    const message = isObj(choice.message) ? choice.message : {};
    const delta: Json = { role: "assistant" };
    if (typeof message.content === "string" && message.content) delta.content = message.content;
    if (typeof message.reasoning_content === "string") delta.reasoning_content = message.reasoning_content;
    if (Array.isArray(message.tool_calls))
      delta.tool_calls = (message.tool_calls as Json[]).map((c, index) => ({ index, ...c }));
    out += sse({ ...base, choices: [{ index: i, delta, finish_reason: null }] });
    out += sse({
      ...base,
      choices: [{ index: i, delta: {}, finish_reason: choice.finish_reason ?? "stop" }],
    });
  }
  if (j.usage) out += sse({ ...base, choices: [], usage: j.usage });
  return `${out}data: [DONE]\n\n`;
}

interface ToolState {
  byId: Map<string, number>;
  next: number;
  last: number;
  legacy: boolean;
}

/**
 * Rewrites a chat completion event stream as it passes: tool-call deltas without an `index`, or in the old
 * `function_call` form, get OpenAI's; `<think>` text becomes `reasoning_content`. `done` gets the usage once: the
 * reported one, or an estimate from the text for the usage views when the provider gave none.
 */
export function fixChatStream(
  body: ReadableStream<Uint8Array>,
  model: ProviderModel,
  prompt: number,
  done: (usage: Usage, estimated: boolean) => void,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const reader = body.getReader();
  const tools = new Map<number, ToolState>();
  const think = new Map<number, ThinkSplitter>();
  let buffer = "";
  let usage: Usage | undefined;
  let completionChars = "";
  let last: Json = {};
  let finished = false;

  const finish = (): string => {
    if (finished) return "";
    finished = true;
    let out = "";
    for (const [index, splitter] of think) {
      const rest = splitter.flush();
      if (rest.content || rest.reasoning) {
        out += sse({
          ...last,
          choices: [
            {
              index,
              delta: {
                ...(rest.content ? { content: rest.content } : {}),
                ...(rest.reasoning ? { reasoning_content: rest.reasoning } : {}),
              },
              finish_reason: null,
            },
          ],
        });
      }
    }
    // An estimate stays TurnPanel's: the harness only ever reports usage the provider gave (job-events.md).
    done(
      usage ?? { promptTokens: prompt, completionTokens: estimateTokens(completionChars) },
      usage === undefined,
    );
    return out;
  };

  const fixChunk = (chunk: Json): Json => {
    const { choices: _c, usage: _u, ...rest } = chunk;
    last = rest;
    const u = usageOf(chunk);
    if (u) usage = u;
    if (!Array.isArray(chunk.choices)) return chunk;
    for (const choice of chunk.choices as Json[]) {
      const index = typeof choice.index === "number" ? choice.index : 0;
      const delta = isObj(choice.delta) ? choice.delta : undefined;
      if (!delta) continue;
      if (model.reasoningFormat === "think_tags" && typeof delta.content === "string") {
        const s = think.get(index) ?? new ThinkSplitter();
        think.set(index, s);
        const { content, reasoning } = s.push(delta.content);
        if (content) delta.content = content;
        else delete delta.content;
        if (reasoning)
          delta.reasoning_content =
            (typeof delta.reasoning_content === "string" ? delta.reasoning_content : "") + reasoning;
      }
      const state = tools.get(index) ?? { byId: new Map(), next: 0, last: 0, legacy: false };
      tools.set(index, state);
      if (isObj(delta.function_call)) {
        const fn = delta.function_call;
        delta.tool_calls = [
          {
            index: 0,
            ...(state.legacy ? {} : { id: "call_0", type: "function" }),
            function: {
              ...(typeof fn.name === "string" ? { name: fn.name } : {}),
              arguments: argsText(fn.arguments),
            },
          },
        ];
        state.legacy = true;
        delete delta.function_call;
      } else if (Array.isArray(delta.tool_calls)) {
        const s = state;
        delta.tool_calls = (delta.tool_calls as Json[]).map((c) => {
          let i: number;
          if (typeof c.index === "number") i = c.index;
          else if (typeof c.id === "string" && c.id) {
            const known = s.byId.get(c.id);
            i = known ?? s.next;
            if (known === undefined) s.byId.set(c.id, i);
          } else i = s.last;
          s.last = i;
          s.next = Math.max(s.next, i + 1);
          const fn = isObj(c.function) ? c.function : undefined;
          return {
            ...c,
            index: i,
            ...(fn ? { function: { ...fn, arguments: argsText(fn.arguments) } } : {}),
          };
        });
      }
      if (choice.finish_reason === "function_call") choice.finish_reason = "tool_calls";
      completionChars +=
        (typeof delta.content === "string" ? delta.content : "") +
        (typeof delta.reasoning_content === "string" ? delta.reasoning_content : "") +
        (typeof delta.reasoning === "string" ? delta.reasoning : "") +
        (Array.isArray(delta.tool_calls) ? JSON.stringify(delta.tool_calls) : "");
    }
    return chunk;
  };

  const line = (l: string): string => {
    const trimmed = l.replace(/\r$/, "");
    if (!trimmed.startsWith("data:")) return `${trimmed}\n`;
    const payload = trimmed.slice(5).trim();
    if (payload === "[DONE]") return `${finish()}data: [DONE]\n`;
    try {
      const json = JSON.parse(payload) as unknown;
      return isObj(json) ? `data: ${JSON.stringify(fixChunk(json))}\n` : `${trimmed}\n`;
    } catch {
      return `${trimmed}\n`;
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        // Read until there is something to pass on: a pull that enqueues nothing isn't called again.
        for (;;) {
          const { done: end, value } = await reader.read();
          if (end) {
            let out = buffer ? line(buffer) : "";
            buffer = "";
            out += finish();
            if (out) controller.enqueue(encoder.encode(out));
            controller.close();
            return;
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          const out = lines.map(line).join("");
          if (out) {
            controller.enqueue(encoder.encode(out));
            return;
          }
        }
      } catch (err) {
        if (!finished) {
          finished = true;
          done(
            usage ?? { promptTokens: prompt, completionTokens: estimateTokens(completionChars) },
            usage === undefined,
          );
        }
        controller.error(err);
      }
    },
    async cancel(reason) {
      if (!finished) {
        finished = true;
        done(
          usage ?? { promptTokens: prompt, completionTokens: estimateTokens(completionChars) },
          usage === undefined,
        );
      }
      await reader.cancel(reason);
    },
  });
}
