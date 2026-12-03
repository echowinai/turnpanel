import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearRunState,
  decideReattach,
  type ProcessProbe,
  type RunState,
  readRunState,
  writeRunState,
} from "./run-state.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "tprs-"));
  dirs.push(d);
  return d;
};

const state: RunState = {
  version: 1,
  vmmPid: 4001,
  gvproxyPid: 4002,
  guestSocket: "/s/g.sock",
  netSocket: "/s/n.sock",
  apiSocket: "/s/a.sock",
  token: "t".repeat(64),
  imageVersion: "base-2026.10.1",
  startedAt: "2026-10-25T10:00:00.000Z",
};

/** A process table: pid to the command line it runs. */
const table = (procs: Record<number, string>): ProcessProbe => ({
  isAlive: (pid) => pid in procs,
  commandLine: (pid) => procs[pid] ?? null,
  kill: () => undefined,
});
const names = { vmm: "turnpanel-vmm", gvproxy: "gvproxy" };

describe("run state file", () => {
  // The state file is private through its 0600 mode, which Windows does not have.
  it.skipIf(process.platform === "win32")("round-trips and is private to the service account", () => {
    const dir = tmp();
    writeRunState(dir, state);
    expect(readRunState(dir)).toEqual(state);
    expect(statSync(join(dir, "state.json")).mode & 0o777).toBe(0o600);
    clearRunState(dir);
    expect(readRunState(dir)).toBeNull();
  });

  it("ignores a damaged or foreign file", () => {
    const dir = tmp();
    writeRunState(dir, { ...state, version: 2 as 1 });
    expect(readRunState(dir)).toBeNull();
    expect(readRunState(join(dir, "missing"))).toBeNull();
  });
});

describe("decideReattach", () => {
  it("does nothing when nothing was recorded", () => {
    expect(decideReattach(null, table({}), names)).toEqual({ kind: "none" });
  });

  it("adopts a VM whose two processes are both still ours", () => {
    const probe = table({
      4001: "/x/turnpanel-vmm /r/vm.json",
      4002: "/opt/homebrew/bin/gvproxy -listen-vfkit",
    });
    expect(decideReattach(state, probe, names)).toEqual({ kind: "adopt", state });
  });

  it("does not adopt a recycled pid that now runs something else", () => {
    const probe = table({ 4001: "/usr/bin/vim notes.txt", 4002: "/opt/homebrew/bin/gvproxy" });
    expect(decideReattach(state, probe, names)).toEqual({ kind: "cleanup", pids: [4002] });
  });

  it("ends the survivor when only one of the pair is left", () => {
    expect(decideReattach(state, table({ 4001: "turnpanel-vmm cfg" }), names)).toEqual({
      kind: "cleanup",
      pids: [4001],
    });
    expect(decideReattach(state, table({ 4002: "gvproxy" }), names)).toEqual({
      kind: "cleanup",
      pids: [4002],
    });
  });

  it("treats a record whose processes are all gone as nothing running", () => {
    expect(decideReattach(state, table({}), names)).toEqual({ kind: "none" });
  });
});
