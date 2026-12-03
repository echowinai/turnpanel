import { describe, expect, it } from "vitest";
import { type Outgoing, stillOutgoing, userMessageCount } from "./outgoing";
import type { Item } from "./transcript";

const user = (text: string, n: number): Item => ({
  type: "user",
  key: `u:${n}`,
  messageId: `msg_${n}`,
  text,
  attachments: [],
  at: "2026-03-02T10:00:00.000Z",
});

const sent = (id: string, text: string, after: number, state: Outgoing["state"] = "sending"): Outgoing => ({
  id,
  text,
  state,
  after,
});

describe("stillOutgoing", () => {
  it("keeps a message until the transcript shows it", () => {
    const before = [user("hello", 1)];
    const waiting = [sent("a", "continue", 1)];
    expect(stillOutgoing(before, waiting)).toEqual(waiting);
    expect(stillOutgoing([...before, user("continue", 2)], waiting)).toEqual([]);
  });

  it("isn't settled by the same text sent before it", () => {
    const items = [user("continue", 1)];
    expect(stillOutgoing(items, [sent("a", "continue", userMessageCount(items))])).toHaveLength(1);
  });

  it("settles repeated messages one arrival each, oldest first", () => {
    const waiting = [sent("a", "go on", 0, "queued"), sent("b", "go on", 0, "queued")];
    expect(stillOutgoing([user("go on", 1)], waiting).map((o) => o.id)).toEqual(["b"]);
    expect(stillOutgoing([user("go on", 1), user("go on", 2)], waiting)).toEqual([]);
  });
});
