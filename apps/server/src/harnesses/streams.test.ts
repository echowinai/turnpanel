import { expect, it } from "vitest";
import { AsyncQueue, StderrTail } from "./streams.js";

it("removes terminal escapes from stderr, including escapes split between chunks, before truncating", async () => {
  const stream = new AsyncQueue<Uint8Array>();
  const tail = new StderrTail(stream);
  for (const part of [
    "\u001b[3",
    "1mBlocked\u001b[0m ",
    "\u001b]8;;https://example.org\u0007help\u001b]8;;\u0007",
  ])
    stream.push(new TextEncoder().encode(part));
  stream.close();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(tail.text()).toBe("Blocked help");
  expect(tail.text(4)).toBe("help");
});
