import { expect, it, vi } from "vitest";
import { FakeLauncher } from "../automations/test-kit.js";
import { DesktopVideo, pictures } from "./desktop-video.js";

it("splits Annex B at picture delimiters across reads and preserves parameter sets", async () => {
  const key = Buffer.from("000000010910000000016742001f0000000168aa0000016588", "hex");
  const delta = Buffer.from("00000001093000000141aa", "hex");
  const bytes = Buffer.concat([key, delta, delta]);
  for (const split of [1, 4, 8, key.length + 2, bytes.length - 1]) {
    async function* chunks() {
      yield bytes.subarray(0, split);
      yield bytes.subarray(split);
    }
    const frames = [];
    for await (const f of pictures(chunks())) frames.push(f);
    expect(frames).toEqual([
      { keyframe: true, payload: key },
      { keyframe: false, payload: delta },
    ]);
  }
});

it("shares video only within a member session and stops at the last disconnect", async () => {
  const pool = new DesktopVideo(),
    launcher = new FakeLauncher();
  const attach = (key: string) =>
    pool.subscribe(key, launcher, "m-sam", "/home/m-sam", {
      frame: vi.fn(),
      buffered: () => 0,
      fallback: vi.fn(),
    });
  const a = attach("one"),
    b = attach("one"),
    c = attach("two");
  await Promise.resolve();
  expect(launcher.processes).toHaveLength(2);
  expect(launcher.last.argv).toContain("libx264");
  a.close();
  expect(launcher.processes[0]?.signals).toEqual([]);
  b.close();
  expect(launcher.processes[0]?.signals).toEqual(["SIGKILL"]);
  expect(launcher.last.signals).toEqual([]);
  c.close();
  expect(launcher.last.signals).toEqual(["SIGKILL"]);
});
