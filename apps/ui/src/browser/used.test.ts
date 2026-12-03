import { describe, expect, it } from "vitest";
import type { Item } from "../jobs/transcript";
import { jobUsedBrowser } from "./used";

const tool = (name: string, input: unknown = {}): Item => ({
  type: "tool",
  key: `k_${name}`,
  callId: `c_${name}`,
  name,
  title: name,
  category: "browser",
  input,
  locations: [],
  status: "ok",
  startedAt: "2026-10-25T09:00:00.000Z",
  output: "",
});

describe("jobUsedBrowser", () => {
  it("spots TurnPanel's browser from any harness", () => {
    expect(jobUsedBrowser([tool("browser_open")])).toBe(true);
    expect(jobUsedBrowser([tool("mcp__turnpanel__browser_snapshot")])).toBe(true);
    expect(jobUsedBrowser([tool("tools_call", { name: "browser.open", input: {} })])).toBe(true);
    expect(jobUsedBrowser([tool("bash", { command: "open -a Chrome" })])).toBe(false);
  });

  it("spots it from a harness on ACP, which names a call only in its title (Cursor)", () => {
    const acp = (title: string): Item => ({ ...(tool("other") as Extract<Item, { type: "tool" }>), title });
    expect(jobUsedBrowser([acp("turnpanel: browser_navigate")])).toBe(true);
    expect(jobUsedBrowser([acp("browser_snapshot")])).toBe(true);
    expect(jobUsedBrowser([acp("Run the browsers list")])).toBe(false);
  });
});
