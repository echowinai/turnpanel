import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import createSoprano, { pcm, UnsafeSpeech } from "./soprano.mjs";
import { normalize, take, tokenizer } from "./soprano-text.mjs";

test("normalize written English before isolating Soprano text", () => {
  for (const [raw, expected] of [
    [
      "It’s $24.50 at 4:05 p.m. on Oct. 21, 2026!",
      "it's twenty-four dollars and fifty cents at four oh five pm on october twenty-first, twenty twenty-six!",
    ],
    ["15 May 2008 at 13:00", "the fifteenth of may, two thousand eight at one o'clock"],
    [
      "£0.01, 1.02 EUR, $2.5M, -3.5%",
      "one penny, one euro and two cents, two point five million dollars, minus three point five percent",
    ],
    ["Ticket 1234 in 1905, PIN 0412", "ticket one two three four in nineteen oh five, pin zero four one two"],
    ["Café… 4-8-2-1, 102nd, 1,000,000", "cafe... four eight two one, one hundred second, one million"],
    ["   🐈  ", ""],
  ])
    assert.equal(normalize(raw), expected);
});

test("release complete sentences, long clauses and bounded units without waiting for a short tail", () => {
  const first = "The staging deploy looks healthy today.";
  const tail = "Two jobs remain.";
  const line = `${first} ${tail}`;
  assert.deepEqual(take(line, false), [first, tail]);
  assert.deepEqual(take(line, true), [line, ""]);
  assert.deepEqual(take("The build passed.", false), ["The build passed.", ""]);
  assert.deepEqual(take("Yes. The build passed.", false), ["Yes. The build passed.", ""]);
  for (const text of ["Ask Dr. Okafor", "Version 3.5 is out", "Yes, it did"]) {
    assert.deepEqual(take(text, false), [null, text]);
    assert.deepEqual(take(text, true), [text, ""]);
  }
  const clause = "I checked all of the settings for this project,";
  assert.deepEqual(take(`${clause} and`, false), [clause, "and"]);
  const words = "word ".repeat(70).trim();
  for (const final of [true, false]) {
    const [head, rest] = take(words, final);
    assert.ok(head.length <= (final ? 240 : 120));
    assert.equal(`${head} ${rest}`, words);
  }
});

test("resampling preserves phase across odd block boundaries, rejects corrupt samples before output", async () => {
  const data = Float32Array.from({ length: 8192 }, (_, i) => Math.sin(i / 50) / 4);
  const chunks = await Array.fromAsync(pcm([data.slice(0, 5), data.slice(5, 4002), data.slice(4002)]));
  assert.deepEqual(chunks, await Array.fromAsync(pcm([data])));
  assert.deepEqual(
    chunks.map((b) => b.length),
    [3840, 3840, 3840, 768],
  );
  const bad = data.slice();
  bad[8000] = NaN;
  await assert.rejects(pcm([bad]).next(), /invalid/);
});

const weights = process.env.SOPRANO_WEIGHTS ?? join(import.meta.dirname, "weights");
const skip = !process.env.SOPRANO_WEIGHTS && !existsSync(join(weights, "onnx/soprano_backbone_kv.onnx"));

test("keep the final list item in context until close or the streaming bound", () => {
  const prefix = "I’ll check for running jobs, queued work,";
  for (const joiner of ["and", "or"]) {
    const open = [prefix, joiner, "pending approvals"].join(" ");
    assert.deepEqual(take(open, false), [null, open]);
    assert.deepEqual(take(open, true), [open, ""]);
    const long = open + " across all the other projects currently running in the workspace";
    assert.ok(take(long, false)[0].length <= 120);
  }
  const line = prefix + " and pending approvals across your spaces.";
  assert.deepEqual(take(line, false), [line, ""]);
});

test("pinned tokenizer reproduces reference prompt ids", { skip }, () => {
  const bpe = tokenizer(JSON.parse(readFileSync(join(weights, "soprano/tokenizer.json"), "utf8")));
  assert.deepEqual(
    bpe.encode("the build passed."),
    [3, 1, 8063, 8004, 8032, 8051, 8039, 8139, 8004, 8046, 8092, 8079, 8034, 8015, 2],
  );
});

test("CPU synthesis streams before append, cancels, drops loops and recovers", {
  skip,
  timeout: 90000,
}, async (t) => {
  const engine = await createSoprano({ weights, threads: 4 });
  t.after(() => engine.close());
  const waiting = new AbortController();
  async function* unfinished() {
    yield { text: "Please check", more: true };
    await new Promise(() => {});
  }
  const read = engine.render(unfinished(), { signal: waiting.signal }).next();
  setImmediate(() => waiting.abort());
  assert.equal((await read).done, true);
  assert.deepEqual(await Array.fromAsync(engine.render("   ")), []);

  let appended = false;
  async function* line() {
    yield { text: "The build passed.", more: true };
    appended = true;
    yield { text: "Two jobs are still running." };
  }
  const cancel = new AbortController();
  const stream = engine.render(line(), { signal: cancel.signal });
  assert.equal((await stream.next()).value.length, 3840);
  assert.equal(appended, false);
  cancel.abort();
  assert.equal((await stream.next()).done, true);
  assert.equal(appended, false);
  for (const cue of ["An approval is waiting on screen.", "A request needs your attention on screen."]) {
    await assert.rejects(engine.render(cue).next(), new UnsafeSpeech("token-loop"));
  }

  // Original four-thread CPU reference. Exact floating-point hashes are
  // opt-in because execution kernels differ across architectures.
  for (const [text, bytes, digest] of [
    ["The build passed.", 58464, "3056b51f394275860b8e0e2050731b701c7d58b8982a957c7e04761036241b81"],
    [
      "A job needs your approval. Please review it on screen.",
      122976,
      "9ed9e52abe25408adcd4e2800994aa54672e8097f787a9c837f685a3bf072993",
    ],
    [
      "The weather is clear today and the train leaves at noon. I will be away from my desk for a while.",
      255072,
      "06b0f568b1e9afea582702fbafaf42684bf227c93398ae564003fa5d14c77958",
    ],
  ]) {
    const frames = await Array.fromAsync(engine.render(text));
    assert.ok(frames.slice(0, -1).every((frame) => Buffer.isBuffer(frame) && frame.length === 3840));
    const audio = Buffer.concat(frames);
    assert.equal(audio.length, bytes);
    assert.ok(audio.some((byte) => byte));
    if (process.env.SOPRANO_EXACT === "1")
      assert.equal(createHash("sha256").update(audio).digest("hex"), digest);
  }
  const joined = Buffer.concat(await Array.fromAsync(engine.render(line())));
  assert.ok(appended);
  assert.ok(joined.length > 58464);
  async function* fragmented() {
    yield { text: "The build passed.", more: true };
    yield { text: "Two jobs are", more: true };
    yield { text: "still running." };
  }
  assert.deepEqual(joined, Buffer.concat(await Array.fromAsync(engine.render(fragmented()))));
  const queue = [{ text: "A job needs your approval.", more: true }, { text: "Please review it on screen." }];
  const buffered = {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      return { value: queue.shift(), done: false };
    },
    tryRead() {
      return queue.shift();
    },
  };
  const cue = Buffer.concat(await Array.fromAsync(engine.render(buffered)));
  assert.equal(cue.length, 122976);
  assert.equal(queue.length, 0);
  await assert.rejects(engine.render("9".repeat(240)).next(), /token-limit/);
});
