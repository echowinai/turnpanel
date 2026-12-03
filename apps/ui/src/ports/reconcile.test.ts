import type { portTools } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import type { LocalForward } from "./desktop-forwards";
import { plan } from "./reconcile";

const SPACE = "spc_marketing";

const forward = (port: number, fields: Partial<portTools.PortForward> = {}): portTools.PortForward => ({
  spaceId: SPACE,
  port,
  localPort: null,
  boundPort: null,
  keep: false,
  allowLan: false,
  bindAddress: null,
  lanRequest: null,
  listenAddress: null,
  lanError: null,
  device: "app-laptop",
  status: "active",
  requestedBy: { type: "person" },
  createdAt: "2026-11-06T10:00:00.000Z",
  ...fields,
});

const local = (port: number, fields: Partial<LocalForward> = {}): LocalForward => ({
  id: `${SPACE}:${port}`,
  spaceId: SPACE,
  port,
  localPort: port,
  host: "127.0.0.1",
  elsewhere: false,
  connections: 0,
  bytesIn: 0,
  bytesOut: 0,
  lastActive: 0,
  problem: null,
  ...fields,
});

const steps = (o: Partial<Parameters<typeof plan>[0]>) =>
  plan({ device: "app-laptop", forwards: [], open: [], openedThisRun: new Set(), ...o }).map((s) =>
    s.do === "close" ? `close ${s.port}` : `${s.do} ${s.forward.port}`,
  );

describe("keeping this computer's listeners in line with the person's forwards", () => {
  it("opens kept forwards again after the app restarts, and clears the ones that weren't kept", () => {
    expect(steps({ forwards: [forward(3000, { keep: true }), forward(5432)] })).toEqual([
      "open 3000",
      "drop 5432",
    ]);
  });

  it("keeps running a forward opened earlier in this run of the app, kept or not", () => {
    expect(steps({ forwards: [forward(5432)], openedThisRun: new Set([`${SPACE}:5432`]) })).toEqual([
      "open 5432",
    ]);
    expect(steps({ forwards: [forward(5432)], open: [local(5432)] })).toEqual([]);
  });

  it("takes up an agent's forward no device runs, and leaves pending requests and other devices alone", () => {
    expect(
      steps({
        forwards: [
          forward(8080, { device: null, requestedBy: { type: "job", jobId: "job_dev" } }),
          forward(6006, { device: null, status: "pending" }),
          forward(9229, { device: "cli-0a1b2c3d4e5f" }),
        ],
      }),
    ).toEqual(["claim 8080"]);
  });

  it("closes what was stopped elsewhere, but not another window's forwards", () => {
    expect(steps({ open: [local(3000), local(4000, { elsewhere: true })] })).toEqual(["close 3000"]);
  });
});

describe("sharing on the local network", () => {
  it("moves a listener that isn't where the server says, keeping the forward", () => {
    expect(
      steps({
        forwards: [
          forward(3000, { allowLan: true }),
          forward(4000),
          forward(5000, { allowLan: true, bindAddress: "192.168.1.23" }),
          forward(6000, { allowLan: true, bindAddress: "192.168.1.23" }),
          forward(7000, { allowLan: true }),
        ],
        open: [
          local(3000),
          local(4000, { host: "::" }),
          local(5000, { host: "0.0.0.0" }),
          local(6000, { host: "192.168.1.23" }),
          local(7000, { host: "::" }),
        ],
      }),
    ).toEqual(["move 3000", "move 4000", "move 5000"]);
  });

  it("leaves another window's listener where it is", () => {
    expect(
      steps({ forwards: [forward(3000, { allowLan: true })], open: [local(3000, { elsewhere: true })] }),
    ).toEqual([]);
  });

  it("moves a listener once the person approves an agent's request, and doesn't retry a move that failed here", () => {
    expect(
      steps({
        forwards: [
          // Approved: the server says shared, this computer still listens on loopback.
          forward(8888, { allowLan: true, bindAddress: "192.168.1.188", listenAddress: "127.0.0.1" }),
          // Tried and failed here: waits for the person to try again.
          forward(3000, { allowLan: true, listenAddress: "127.0.0.1", lanError: "Port 3000 is taken." }),
          // Failed somewhere else than where it listens now: worth another go.
          forward(4000, { allowLan: true, listenAddress: "10.0.0.5", lanError: "Port 4000 is taken." }),
          // Asked but not answered: stays where it is.
          forward(5000, { lanRequest: { bindAddress: null, jobId: "job_dev", at: "2026-11-07T10:00:00Z" } }),
        ],
        open: [local(8888), local(3000), local(4000), local(5000)],
      }),
    ).toEqual(["move 8888", "move 4000"]);
  });
});
