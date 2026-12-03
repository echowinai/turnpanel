import { modelTools } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import {
  fitChatRequest,
  fixChatStream,
  fixCompletion,
  streamFromCompletion,
  ThinkSplitter,
  type Usage,
} from "./compat.js";

const model = (o: Partial<modelTools.ProviderModel> = {}) =>
  modelTools.providerModel.parse({ id: "m", ...o });

function streamOf(lines: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const l of lines) c.enqueue(encoder.encode(l));
      c.close();
    },
  });
}

async function readEvents(
  lines: string[],
  m = model(),
): Promise<{ chunks: Record<string, unknown>[]; usage: Usage; estimated: boolean; done: boolean }> {
  let usage: Usage = { promptTokens: -1, completionTokens: -1 };
  let estimated = false;
  const text = await new Response(
    fixChatStream(streamOf(lines), m, 10, (u, e) => {
      usage = u;
      estimated = e;
    }),
  ).text();
  const data = text
    .split("\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => l.slice(6));
  return {
    chunks: data.filter((d) => d !== "[DONE]").map((d) => JSON.parse(d) as Record<string, unknown>),
    usage,
    estimated,
    done: data.includes("[DONE]"),
  };
}

const deltas = (chunks: Record<string, unknown>[]) =>
  chunks.flatMap((c) =>
    ((c.choices as { delta: Record<string, unknown> }[] | undefined) ?? []).map((x) => x.delta),
  );

describe("fitting a request to the model", () => {
  it("renames developer messages to system, and folds system into the first user message when there is no system role", () => {
    const body = {
      messages: [
        { role: "developer", content: "Be brief." },
        { role: "user", content: "Hi" },
      ],
    };
    expect(fitChatRequest(body, model()).messages).toEqual([
      { role: "system", content: "Be brief." },
      { role: "user", content: "Hi" },
    ]);
    expect(fitChatRequest(body, model({ systemRole: false })).messages).toEqual([
      { role: "user", content: "Be brief.\n\nHi" },
    ]);
    // The original is left alone.
    expect(body.messages[0]?.role).toBe("developer");
  });

  it("passes reasoning the way the model takes it, and drops it for models without", () => {
    const body = { reasoning_effort: "high", messages: [] };
    expect(
      fitChatRequest(body, model({ reasoning: true, reasoningFormat: "reasoning_effort" })),
    ).toMatchObject({
      reasoning_effort: "high",
    });
    const openrouter = fitChatRequest(body, model({ reasoning: true, reasoningFormat: "reasoning" }));
    expect(openrouter.reasoning).toEqual({ effort: "high" });
    expect(openrouter.reasoning_effort).toBeUndefined();
    expect(
      fitChatRequest(body, model({ reasoning: true, reasoningFormat: "think_tags" })).reasoning_effort,
    ).toBeUndefined();
    expect(fitChatRequest(body, model()).reasoning_effort).toBeUndefined();
  });

  it("keeps the output limit, drops tools for a model without them and asks streams for usage", () => {
    const fitted = fitChatRequest(
      { max_tokens: 100_000, stream: true, tools: [{ type: "function" }], tool_choice: "auto", messages: [] },
      model({ maxOutputTokens: 4096, tools: false }),
    );
    expect(fitted).toMatchObject({ max_tokens: 4096, stream: true, stream_options: { include_usage: true } });
    expect(fitted.tools).toBeUndefined();
    expect(fitted.tool_choice).toBeUndefined();
    const whole = fitChatRequest({ stream: true, messages: [] }, model({ streaming: false }));
    expect(whole.stream).toBe(false);
    expect(whole.stream_options).toBeUndefined();
  });
});

describe("think tags", () => {
  it("finds tags cut between chunks", () => {
    const s = new ThinkSplitter();
    const parts = ["<th", "ink>plan ", "this</thi", "nk>Answer", " <"];
    const out = parts.map((p) => s.push(p));
    const rest = s.flush();
    expect(out.map((o) => o.reasoning).join("") + rest.reasoning).toBe("plan this");
    expect(out.map((o) => o.content).join("") + rest.content).toBe("Answer <");
  });
});

describe("fixing a streamed answer", () => {
  const chunk = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta, ...extra }] })}\n\n`;

  it("gives tool-call deltas without an index one, by id and then by continuation", async () => {
    const { chunks } = await readEvents([
      chunk({ tool_calls: [{ id: "a", type: "function", function: { name: "read", arguments: "" } }] }),
      chunk({ tool_calls: [{ function: { arguments: '{"path":' } }] }),
      chunk({ tool_calls: [{ function: { arguments: '"x"}' } }] }),
      chunk({
        tool_calls: [{ id: "b", type: "function", function: { name: "ls", arguments: { dir: "." } } }],
      }),
      chunk({}, { finish_reason: "tool_calls" }),
      "data: [DONE]\n\n",
    ]);
    const calls = deltas(chunks).flatMap(
      (d) => (d.tool_calls as Record<string, unknown>[] | undefined) ?? [],
    );
    expect(calls.map((c) => c.index)).toEqual([0, 0, 0, 1]);
    // Arguments given as an object become the string OpenAI clients expect.
    expect((calls[3]?.function as { arguments: string } | undefined)?.arguments).toBe('{"dir":"."}');
  });

  it("turns the old function_call form into tool calls", async () => {
    const { chunks } = await readEvents([
      chunk({ function_call: { name: "read", arguments: "" } }),
      chunk({ function_call: { arguments: "{}" } }),
      chunk({}, { finish_reason: "function_call" }),
      "data: [DONE]\n\n",
    ]);
    const calls = deltas(chunks).flatMap(
      (d) => (d.tool_calls as Record<string, unknown>[] | undefined) ?? [],
    );
    expect(calls[0]).toMatchObject({ index: 0, id: "call_0", type: "function", function: { name: "read" } });
    expect(calls[1]).toMatchObject({ index: 0, function: { arguments: "{}" } });
    const last = chunks.at(-1)?.choices as { finish_reason: string }[];
    expect(last[0]?.finish_reason).toBe("tool_calls");
  });

  it("moves <think> text into reasoning_content", async () => {
    const { chunks } = await readEvents(
      [chunk({ content: "<think>hm" }), chunk({ content: "m</think>Hello" }), "data: [DONE]\n\n"],
      model({ reasoning: true, reasoningFormat: "think_tags" }),
    );
    const d = deltas(chunks);
    expect(d.map((x) => x.reasoning_content ?? "").join("")).toBe("hmm");
    expect(d.map((x) => x.content ?? "").join("")).toBe("Hello");
  });

  it("reports the usage the stream gave, or estimates it from the text when there was none", async () => {
    const reported = await readEvents([
      chunk({ content: "hi" }),
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 1 } })}\n\n`,
      "data: [DONE]\n\n",
    ]);
    expect(reported).toMatchObject({
      usage: { promptTokens: 3, completionTokens: 1 },
      estimated: false,
      done: true,
    });
    const missing = await readEvents([chunk({ content: "a longer answer here" }), "data: [DONE]\n\n"]);
    expect(missing.estimated).toBe(true);
    expect(missing.usage).toEqual({ promptTokens: 10, completionTokens: 5 });
    // An estimate never goes into the stream: the harness only reports usage the provider gave.
    expect(missing.chunks.some((c) => "usage" in c)).toBe(false);
  });

  it("copes with events split across reads", async () => {
    const whole = chunk({ content: "split" });
    const { chunks } = await readEvents([whole.slice(0, 9), whole.slice(9), "data: [DONE]\n\n"]);
    expect(deltas(chunks)[0]?.content).toBe("split");
  });
});

describe("whole answers", () => {
  it("fixes tool calls and think tags, and estimates missing usage", () => {
    const fixed = fixCompletion(
      {
        choices: [
          {
            message: {
              role: "assistant",
              content: "<think>why</think> ok",
              function_call: { name: "f", arguments: {} },
            },
            finish_reason: "function_call",
          },
        ],
      },
      model({ reasoning: true, reasoningFormat: "think_tags" }),
      7,
    );
    expect(fixed.estimated).toBe(true);
    expect(fixed.usage.promptTokens).toBe(7);
    const choice = (fixed.json as { choices: Record<string, unknown>[] }).choices[0] as Record<
      string,
      unknown
    >;
    expect(choice.finish_reason).toBe("tool_calls");
    expect(choice.message).toMatchObject({
      content: "ok",
      reasoning_content: "why",
      tool_calls: [{ id: "call_0", type: "function", function: { name: "f", arguments: "{}" } }],
    });
  });

  it("streams a whole answer for a server that can't stream", () => {
    const text = streamFromCompletion({
      id: "x",
      choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    expect(text).toContain('"content":"hello"');
    expect(text).toContain('"usage"');
    expect(text.trim().endsWith("data: [DONE]")).toBe(true);
  });
});
