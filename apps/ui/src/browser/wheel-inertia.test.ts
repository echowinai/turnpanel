import { describe, expect, it } from "vitest";
import { type Fling, QUIET_MS, step, WheelInertia } from "./wheel-inertia";

/** Runs a fling to its end at 60 frames a second: how far it travels and how many frames it takes. */
function run(f: Fling | null) {
  if (!f) throw new Error("no fling");
  let t = f.t;
  let dy = 0;
  let frames = 0;
  for (;;) {
    t += 16;
    const d = step(f, t);
    if (!d) break;
    dy += d.dy;
    frames += 1;
  }
  return { dy, frames };
}

describe("wheel inertia", () => {
  it("carries a fast gesture on after the wheel stops, slowing to a stop in its direction", () => {
    const inertia = new WheelInertia();
    for (let i = 0; i <= 5; i++) inertia.wheel(i * 16, 0, 30);
    const f = inertia.release(5 * 16 + QUIET_MS);
    const { dy, frames } = run(f);
    expect(dy).toBeGreaterThan(200);
    expect(frames).toBeGreaterThan(10);

    const f2 = inertia.release(1000);
    expect(f2).toBeNull();
  });

  it("adds nothing to a gesture that already slowed down by itself, as a trackpad with momentum does", () => {
    const inertia = new WheelInertia();
    const deltas = [30, 20, 12, 6, 3, 2, 1, 1];
    for (const [i, dy] of deltas.entries()) inertia.wheel(i * 16, 0, dy);
    expect(inertia.release(deltas.length * 16 + QUIET_MS)).toBeNull();
  });

  it("adds nothing to a single wheel click", () => {
    const inertia = new WheelInertia();
    inertia.wheel(0, 0, 100);
    expect(inertia.release(QUIET_MS)).toBeNull();
  });

  it("starts over when the gesture reverses", () => {
    const inertia = new WheelInertia();
    for (let i = 0; i < 5; i++) inertia.wheel(i * 16, 0, 30);
    inertia.wheel(80, 0, -30);
    expect(inertia.release(80 + QUIET_MS)).toBeNull();
  });

  it("caps how fast a wheel spin carries on", () => {
    const inertia = new WheelInertia();
    for (let i = 0; i <= 5; i++) inertia.wheel(i * 10, 0, 500);
    expect(inertia.release(50 + QUIET_MS)?.vy).toBeLessThanOrEqual(4);
  });
});
