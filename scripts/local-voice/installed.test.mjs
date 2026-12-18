import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

const skip = !existsSync(join(import.meta.dirname, ".runtime/ready"));
test("native worker streams, cancels, recognizes synthetic speech and discards unfinished EOF", {
  skip,
  timeout: 90000,
}, async (t) => {
  const child = spawn(join(import.meta.dirname, "run.sh"), ["soprano"], { env: { PATH: "/usr/bin:/bin" } });
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  const exit = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  function send(request) {
    child.stdin.write(`${JSON.stringify(request)}\n`);
  }
  async function read(id) {
    const { value } = await lines.next();
    const event = JSON.parse(value);
    assert.equal(event.id, id);
    return event;
  }
  const start = performance.now();
  send({
    id: 1,
    text: "I checked the staging deploy and everything looks healthy, so the release can go ahead as soon as you approve it on screen.",
    more: true,
  });
  assert.ok((await read(1)).audio);
  t.diagnostic(`Cold first frame ms ${Math.round(performance.now() - start)}`);
  send({ cancel: 1 });
  let late = 0;
  while (!(await read(1)).done) late++;
  assert.ok(late < 40);
  send({ id: 2, text: "An unfinished", more: true, debug: true });
  assert.ok((await read(2)).stats);
  send({ cancel: 2 });
  assert.ok((await read(2)).done);
  for (const [id, text, drop] of [
    [3, "An approval is waiting on screen.", "token-loop"],
    [8, "A request needs your attention on screen.", "token-loop"],
    [4, "9".repeat(240), "token-limit"],
  ]) {
    send({ id, text });
    assert.deepEqual(await read(id), { id, drop });
    assert.deepEqual(await read(id), { id, done: true });
  }
  const warm = performance.now();
  send({ id: 5, text: "The build passed.", more: true });
  const first = Buffer.from((await read(5)).audio, "base64");
  assert.equal(first.length, 3840);
  t.diagnostic(`Warm first frame ms ${Math.round(performance.now() - warm)}`);
  send({ append: 5, text: "Two jobs are", more: true });
  send({ append: 5, text: "still running.", more: false });
  const frames = [first];
  for (;;) {
    const event = await read(5);
    if (event.done) break;
    frames.push(Buffer.from(event.audio, "base64"));
  }
  const bytes = Buffer.concat(frames);
  assert.ok(bytes.length);
  t.diagnostic(`Warm synthesis speed ${(bytes.length / 48 / (performance.now() - warm)).toFixed(2)}x`);
  async function recognize(id, bytes) {
    const pcm = Buffer.alloc(2 * Math.floor(bytes.length / 3));
    for (let i = 0; i < pcm.length / 2; i++)
      pcm.writeInt16LE(bytes.readInt16LE(2 * Math.floor(i * 1.5)), 2 * i);
    send({ id, pcm: pcm.toString("base64") });
    const result = await read(id);
    assert.equal(result.speech, true);
    return result.text;
  }
  assert.match(await recognize(6, bytes), /build passed.*(two|2) jobs are still running/i);
  for (const [id, cue] of [
    [10, "A job needs your approval. Please review it on screen."],
    [11, "A job needs your input. Please review it on screen."],
    [12, "The weather is clear today and the train leaves at noon. I will be away from my desk for a while."],
    [13, "Please check the status of the deployment"],
  ]) {
    if (id === 13) {
      send({ id, text: "Please check the", more: true });
      send({ append: id, text: "status of the deployment", more: false });
    } else send({ id, text: cue });
    const chunks = [];
    for (;;) {
      const reply = await read(id);
      if (reply.done) break;
      const chunk = Buffer.from(reply.audio, "base64");
      assert.equal(chunk.toString("base64"), reply.audio);
      assert.ok(chunk.length > 0 && chunk.length <= 3840 && chunk.length % 2 === 0);
      chunks.push(chunk);
    }
    assert.ok(chunks.length > 8);
    const words = (text) => text.toLowerCase().match(/[a-z]+/g);
    assert.deepEqual(words(await recognize(id + 10, Buffer.concat(chunks))), words(cue));
  }
  send({ id: 7, text: "Unfinished", more: true, debug: true });
  assert.ok((await read(7)).stats);
  send({ append: 7, text: "fragment", more: true });
  child.stdin.end();
  const end = await read(7);
  assert.equal(end.done, true);
  assert.equal(end.audio, undefined);
  assert.ok(Number.isFinite(end.peakRssKiB));
  assert.ok((await lines.next()).done);
  assert.deepEqual(await exit, [0, null]);
});
