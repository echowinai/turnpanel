import { expect, it, vi } from "vitest";
import type { RuntimeEvent, SpaceRuntime } from "../runtime/types.js";
import { AutomationStartup } from "./startup.js";

it("waits for a healthy guest and ensured user, then invalidates readiness on restart", async () => {
  let status = "starting";
  let connected = false;
  let event: (e: RuntimeEvent) => void = () => {};
  let now = 100;
  const hello = vi.fn(async () => ({}));
  const ensure = vi.fn(async () => {});
  const unsubscribe = vi.fn();
  const runtime = {
    status: () => status,
    agent: () => ({ connected, hello }),
    on: (_: string, cb: typeof event) => {
      event = cb;
      return unsubscribe;
    },
  } as unknown as SpaceRuntime;
  const startup = new AutomationStartup(runtime, "spc_test", ensure, () => now);
  expect(startup.read()).toEqual({ startedAt: 100, ready: false });
  expect(hello).not.toHaveBeenCalled();
  status = "running";
  connected = true;
  startup.read();
  await vi.waitFor(() => expect(startup.read().ready).toBe(true));
  expect(ensure).toHaveBeenCalledOnce();
  now = 1000;
  event({ kind: "status", spaceId: "spc_test", status: "restarting", previous: "running" });
  status = "restarting";
  expect(startup.read()).toEqual({ startedAt: 1000, ready: false });
  startup.stop();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("keeps waiting for user setup and ignores a stale probe", async () => {
  let event: (e: RuntimeEvent) => void = () => {};
  let release: () => void = () => {};
  const ensure = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const runtime = {
    status: () => "running",
    agent: () => ({ connected: true, hello: async () => ({}) }),
    on: (_: string, cb: typeof event) => {
      event = cb;
      return () => {};
    },
  } as unknown as SpaceRuntime;
  const startup = new AutomationStartup(runtime, "spc_test", ensure);
  startup.read();
  await vi.waitFor(() => expect(ensure).toHaveBeenCalledOnce());
  expect(startup.read().ready).toBe(false);
  event({ kind: "status", spaceId: "spc_test", status: "starting", previous: "restarting" });
  release();
  await new Promise((resolve) => setImmediate(resolve));
  expect(startup.read().ready).toBe(false);
  release();
  startup.stop();
});

it("does not report readiness when the guest user cannot be ensured", async () => {
  const ensure = vi.fn().mockRejectedValue(new Error("users.ensure unavailable"));
  const runtime = {
    status: () => "running",
    agent: () => ({ connected: true, hello: async () => ({}) }),
    on: () => () => {},
  } as unknown as SpaceRuntime;
  const startup = new AutomationStartup(runtime, "spc_test", ensure);
  startup.read();
  await new Promise((resolve) => setImmediate(resolve));
  expect(ensure).toHaveBeenCalledOnce();
  expect(startup.read().ready).toBe(false);
  startup.stop();
});
