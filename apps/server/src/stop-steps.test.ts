import { describe, expect, it } from "vitest";
import { runStopSteps } from "./stop-steps.js";

describe("stopping the server", () => {
  it("goes on past a step that never finishes, and names it", async () => {
    const lines: string[] = [];
    const ran: string[] = [];
    await runStopSteps(
      [
        ["the browser", () => new Promise(() => undefined)],
        ["the VMs", () => void ran.push("vms")],
      ],
      (line) => lines.push(line),
      50,
    );
    expect(ran).toEqual(["vms"]);
    expect(lines).toEqual(["Stopping: the browser didn't finish in 0.05 seconds; going on without it."]);
  });

  it("goes on past a step that fails, sync or async", async () => {
    const lines: string[] = [];
    const ran: string[] = [];
    await runStopSteps(
      [
        [
          "the tunnel",
          () => {
            throw new Error("socket closed");
          },
        ],
        ["the add-on", () => Promise.reject(new Error("gone"))],
        ["the databases", () => void ran.push("db")],
      ],
      (line) => lines.push(line),
    );
    expect(ran).toEqual(["db"]);
    expect(lines).toEqual([
      "Stopping: the tunnel socket closed; going on without it.",
      "Stopping: the add-on gone; going on without it.",
    ]);
  });

  it("runs the steps one after another and says nothing when they are quick", async () => {
    const lines: string[] = [];
    const order: number[] = [];
    await runStopSteps(
      [
        ["one", async () => order.push(1)],
        ["two", () => order.push(2)],
      ],
      (line) => lines.push(line),
    );
    expect(order).toEqual([1, 2]);
    expect(lines).toEqual([]);
  });
});
