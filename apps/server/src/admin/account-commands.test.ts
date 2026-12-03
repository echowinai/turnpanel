import { describe, expect, it } from "vitest";
import { buildHostCommands, type HostCommandDeps } from "./commands.js";

// `turnpanel account connect` and `disconnect` (cli.md section 3) over the admin socket.
function harness(opts: { connected?: boolean; polls?: string[]; owner?: boolean } = {}) {
  const audits: { action: string; details: Record<string, unknown> }[] = [];
  const by: string[] = [];
  const polls = [...(opts.polls ?? ["pending", "connected"])];
  let connected = opts.connected ?? false;
  const step = {
    status: "pending" as const,
    attemptId: "req_1",
    userCode: "WDJB-MJHT",
    verificationUri: "https://account.example.org/device",
    expiresAt: "2026-10-30T12:10:00.000Z",
    interval: 5,
  };
  const account = {
    get info() {
      return {
        connected,
        email: connected ? "sam@example.org" : null,
        plan: connected ? "pro" : null,
      } as never;
    },
    startConnect: async (who: string) => {
      by.push(who);
      return step;
    },
    pollConnect: async () => {
      const next = polls.shift();
      if (next === "connected") {
        connected = true;
        return { status: "connected" as const, account: { email: "sam@example.org", plan: "pro" } as never };
      }
      return next === "pending" ? step : { status: next as "denied" | "expired" };
    },
    disconnect: async () => {
      connected = false;
    },
  };
  const deps = {
    db: { get: () => (opts.owner === false ? undefined : { user_id: "usr_sam" }) },
    account,
    sleep: async () => undefined,
    recordAudit: (action: string, details: Record<string, unknown>) => audits.push({ action, details }),
  } as unknown as HostCommandDeps;
  const commands = buildHostCommands(deps);
  const run = async (name: string) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await (commands.get(name) as NonNullable<ReturnType<typeof commands.get>>)([], {
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      signal: new AbortController().signal,
    });
    return { code, out: out.join(""), err: err.join("") };
  };
  return { run, audits, by };
}

describe("account connect over the admin socket", () => {
  it("prints the link and code, waits for approval, and records the connection as the owner's", async () => {
    const h = harness();
    const r = await h.run("account connect");
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("https://account.example.org/device");
    expect(r.out).toContain("WDJB-MJHT");
    expect(r.out).toContain("Connected to sam@example.org (pro)");
    expect(h.by).toEqual(["usr_sam"]);
    expect(h.audits).toEqual([
      { action: "account_connection.changed", details: { change: "connected", plan: "pro" } },
    ]);
  });

  it("says plainly when the code is declined or expires", async () => {
    expect((await harness({ polls: ["denied"] }).run("account connect")).err).toContain("declined");
    expect((await harness({ polls: ["expired"] }).run("account connect")).err).toContain("expired");
  });

  it("needs an owner, and leaves an existing connection alone", async () => {
    // The socket prints a thrown error and exits 1.
    await expect(harness({ owner: false }).run("account connect")).rejects.toThrow(/turnpanel setup/);
    const already = harness({ connected: true });
    const r = await already.run("account connect");
    expect(r.out).toContain("already connected to sam@example.org");
    expect(already.by).toEqual([]);
  });

  it("disconnects and records it, and says so when there was nothing to disconnect", async () => {
    const h = harness({ connected: true });
    expect((await h.run("account disconnect")).out).toContain("Disconnected from sam@example.org");
    expect(h.audits).toEqual([{ action: "account_connection.changed", details: { change: "disconnected" } }]);
    expect((await harness().run("account disconnect")).out).toContain("isn't connected");
  });
});
