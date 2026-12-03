import { describe, expect, it } from "vitest";
import { BARGE_IN_HOLD_MS, BARGE_IN_LEVEL, BargeInDetector } from "./barge-in";

describe("BargeInDetector", () => {
  const loud = BARGE_IN_LEVEL * 2;

  it("fires once, after speech has stayed loud for the hold time while the reply plays", () => {
    const d = new BargeInDetector();
    const results: boolean[] = [];
    for (let ms = 0; ms < BARGE_IN_HOLD_MS + 100; ms += 20) results.push(d.hear(loud, 20, true));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.findIndex(Boolean) * 20).toBeGreaterThanOrEqual(BARGE_IN_HOLD_MS - 20);
  });

  it("does not count a blip of room noise", () => {
    const d = new BargeInDetector();
    for (let i = 0; i < 5; i++) expect(d.hear(loud, 20, true)).toBe(false);
    expect(d.hear(0, 20, true)).toBe(false);
    for (let i = 0; i < 5; i++) expect(d.hear(loud, 20, true)).toBe(false);
  });

  it("does nothing when no reply is playing, and arms again afterwards", () => {
    const d = new BargeInDetector();
    for (let i = 0; i < 50; i++) expect(d.hear(loud, 20, false)).toBe(false);
    let fired = 0;
    for (let i = 0; i < 20; i++) fired += d.hear(loud, 20, true) ? 1 : 0;
    expect(fired).toBe(1);
    d.hear(loud, 20, false);
    let again = 0;
    for (let i = 0; i < 20; i++) again += d.hear(loud, 20, true) ? 1 : 0;
    expect(again).toBe(1);
  });
});
