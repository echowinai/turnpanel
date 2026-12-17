import assert from "node:assert/strict";
import { test } from "vitest";
import { localTurn, narration } from "./local-turn";

function scenario({ state = "idle", delivered = "turn", events = [] as unknown[], abort = false } = {}) {
  const calls: [string, unknown][] = [],
    controller = new AbortController();
  const api = {
    async callTool(name: string, input: { latest?: boolean }) {
      calls.push([name, input]);
      if (name === "director.get") return { state, enabled: true, jobId: "j", spaceId: "s" };
      if (name === "jobs.send") {
        if (abort) controller.abort();
        return { delivered };
      }
      if (name === "jobs.get") return { events: input.latest ? [{ seq: 41 }] : events };
      throw new Error("Unexpected API");
    },
  };
  return {
    calls,
    result: localTurn(api as Parameters<typeof localTurn>[0], "s", "j", "Do not deploy.", controller.signal),
  };
}
function ev(seq: number, kind: string, data: unknown, turnId = "a") {
  return { seq, kind, data, turnId };
}
const user = ev(42, "message.user", { text: "Do not deploy." });
test("preserves request, ignores stale turns and reads the final reply", async () => {
  const { result, calls } = scenario({
    events: [
      user,
      ev(43, "message.assistant", { text: "Checking." }),
      ev(44, "message.assistant", { text: "No changes made." }),
      ev(45, "message.assistant", { text: "Wrong." }, "b"),
      ev(46, "turn.ended", { outcome: "done" }),
    ],
  });
  assert.equal(await result, "No changes made.");
  assert.deepEqual(
    calls.filter(([name]) => name === "jobs.send"),
    [["jobs.send", { jobId: "j", message: { text: "Do not deploy." } }]],
  );
});
test("no work on pause", async () => {
  const { result, calls } = scenario({ state: "paused" });
  await assert.rejects(result, /Director changed/);
  assert.equal(calls.length, 2);
});
test("mute does not cancel work", async () => {
  const { result, calls } = scenario({ abort: true });
  await assert.rejects(result, { name: "AbortError" });
  assert.ok(!calls.some(([n]) => n === "jobs.stop"));
});
test("queued requests leave prior answer alone", async () => {
  assert.match(await scenario({ delivered: "queued" }).result, /follow-up/);
});
test("approval remains on screen", async () => {
  assert.match(await scenario({ events: [user, ev(43, "approval.requested", {})] }).result, /on screen/);
});
test("formatting and long text stay on screen", () => {
  for (const text of ["<button>Open</button>", "long ".repeat(70), "https://example.com", "API key"])
    assert.match(narration(text), /in chat/);
});
