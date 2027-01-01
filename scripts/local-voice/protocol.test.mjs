import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { serve } from "./protocol.mjs";

class UnsafeSpeech extends Error {}
function pipes(render) {
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = [];
  output.on("data", (chunk) => replies.push(JSON.parse(chunk)));
  const done = serve(
    { UnsafeSpeech, tts: { render }, detector: { accepts: async () => false } },
    input,
    output,
  );
  function send(request) {
    input.write(`${JSON.stringify(request)}\n`);
  }
  return { input, output, replies, done, send };
}

test("preserve each public drop reason, redact unexpected details and finish each line", async () => {
  const p = pipes(async function* (parts) {
    yield Promise.reject(new UnsafeSpeech(parts.tryRead().text));
  });
  const reasons = ["token-loop", "token-limit", "tone", "invalid", "private detail"];
  for (const [id, text] of reasons.entries()) p.send({ id, text });
  p.input.end();
  await p.done;
  assert.deepEqual(
    p.replies,
    reasons.flatMap((reason, id) => [
      { id, drop: id === 4 ? "invalid" : reason },
      { id, done: true },
    ]),
  );
});

test("cancel wakes waiting input, suppresses late audio and releases queued requests", {
  timeout: 3000,
}, async () => {
  const p = pipes(async function* (parts, { signal }) {
    for await (const part of parts) {
      yield Buffer.alloc(3840);
      if (part.text === "active") {
        await once(signal, "abort");
        yield Buffer.alloc(2);
      }
    }
  });
  for (const [id, text] of ["waiting", "active"].entries()) {
    p.send({ id, text, more: true });
    await once(p.output, "data");
    p.send({ cancel: id });
    await once(p.output, "data");
  }
  p.send({ id: 2, pcm: "" });
  p.input.end();
  await p.done;
  assert.deepEqual(
    p.replies.map(({ id, done }) => [id, !!done]),
    [
      [0, false],
      [0, true],
      [1, false],
      [1, true],
      [2, true],
    ],
  );
  assert.equal(p.replies[4].speech, false);
});

test("append in order and EOF wakes an open line without dropping complete requests", {
  timeout: 3000,
}, async () => {
  const seen = [];
  const p = pipes(async function* (parts) {
    for await (const part of parts) {
      if (!part) break;
      seen.push(part.text);
      yield Buffer.alloc(2);
    }
  });
  p.send({ id: 1, debug: true, text: "first", more: true });
  p.send({ append: 1, text: "second", more: true });
  p.send({ id: 2, text: "last" });
  p.input.end();
  await p.done;
  assert.deepEqual(seen, ["first", "second", "last"]);
  assert.ok(Number.isFinite(p.replies[0].stats.cpuMs));
  assert.equal(p.replies[1].format, "s16le-mono");
  assert.equal(p.replies[1].sampleRate, 24000);
  assert.ok(Number.isFinite(p.replies[1].emittedAt));
  assert.equal(p.replies.filter((r) => r.done).length, 2);
});

test("reject noncanonical base64 and incomplete PCM samples", async () => {
  for (const pcm of ["AQ==", "AA A=", "!!"]) {
    const p = pipes();
    p.send({ id: 1, pcm });
    p.input.end();
    await assert.rejects(p.done);
    assert.deepEqual(p.replies, []);
  }
});
