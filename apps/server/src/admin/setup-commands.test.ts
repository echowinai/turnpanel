import { ApiError } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { buildHostCommands, type HostCommandDeps, statusTunnel } from "./commands.js";

// `turnpanel setup --owner-turnpanel`, `status --json` and `doctor --json` (cli.md section 3), the commands TurnPanel
// Cloud's fleet agent runs (cloud-protocol.md section 3), over the admin socket.
function harness(opts: { owner?: boolean; critical?: boolean; tunnel?: () => unknown } = {}) {
  let owner = opts.owner ?? false;
  const made: unknown[] = [];
  const names: string[] = [];
  const computers: string[] = [];
  const readout = {
    overall: opts.critical ? "critical" : "pass",
    checkedAt: "2026-11-11T09:00:00.000Z",
    checks: [
      {
        id: "node.disk_free",
        scope: "node",
        spaceId: null,
        status: opts.critical ? "critical" : "pass",
        title: "Disk space",
        detail: "40 GB free.",
        fix: null,
      },
    ],
  };
  const deps = {
    version: "2.0.0-test",
    // As the server passes it: the node's whole identity, keys included, of which only the id and name are printed.
    node: {
      id: "node_fictional01",
      name: "studio",
      privateKey: { fictional: true },
      publicKeyText: "MCow-fictional",
    },
    publicUrl: () => "https://studio.example.org",
    publicSource: () => "tunnel",
    health: { latest: () => undefined, run: async () => readout },
    account: { info: { connected: true, managed: true, email: null } },
    ownerExists: () => owner,
    createOwner: async (input: unknown) => {
      if (owner) throw new ApiError("conflict", "This organization already has an owner.");
      owner = true;
      made.push(input);
      return { personId: "usr_robin" };
    },
    setOrganizationName: (name: string) => names.push(name),
    setComputerName: (name: string) => computers.push(name),
    signinLink: () => "tok",
    tunnel: opts.tunnel,
  } as unknown as HostCommandDeps;
  const commands = buildHostCommands(deps);
  const run = async (name: string, args: string[] = []) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await (commands.get(name) as NonNullable<ReturnType<typeof commands.get>>)(args, {
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      signal: new AbortController().signal,
    });
    return { code, out: out.join(""), err: err.join("") };
  };
  return { run, made, names, computers };
}

const linked = [
  "--owner-turnpanel=tpu_robin_1",
  "--email=robin@example.org",
  "--name=Robin Okafor",
  "--organization=Northwind Studio",
];

describe("setup with a TurnPanel account", () => {
  it("makes the owner linked to the account with no password, names the organization and prints no link", async () => {
    const h = harness();
    const r = await h.run("setup", linked);
    expect(r.code, r.err).toBe(0);
    expect(h.made).toEqual([
      { name: "Robin Okafor", email: "robin@example.org", turnpanel: { userId: "tpu_robin_1" } },
    ]);
    expect(h.names).toEqual(["Northwind Studio"]);
    expect(r.out).not.toContain("sign-in-link");
  });

  it("names the computer when given --computer, and leaves it as it is without", async () => {
    const h = harness();
    expect((await h.run("setup", [...linked, "--computer=Robin's studio"])).code).toBe(0);
    expect(h.computers).toEqual(["Robin's studio"]);
    const plain = harness();
    await plain.run("setup", linked);
    expect(plain.computers).toEqual([]);
  });

  it("exits 3 with 'already has an owner' when there is one, and changes nothing", async () => {
    const h = harness({ owner: true });
    const r = await h.run("setup", linked);
    expect(r.code).toBe(3);
    expect(r.err).toContain("already has an owner");
    expect(h.made).toEqual([]);
    expect(h.names).toEqual([]);
  });

  it("needs the email and name", async () => {
    await expect(harness().run("setup", ["--owner-turnpanel=tpu_robin_1"])).rejects.toMatchObject({
      code: "invalid_input",
    });
  });
});

describe("status and doctor for programs", () => {
  it("status --json says the version and whether it is healthy", async () => {
    const ok = JSON.parse((await harness().run("status", ["--json"])).out);
    expect(ok).toMatchObject({ version: "2.0.0-test", healthy: true, account: { connected: true } });
    expect(ok.node).toEqual({ id: "node_fictional01", name: "studio" });
    const bad = JSON.parse((await harness({ critical: true }).run("status", ["--json"])).out);
    expect(bad).toMatchObject({ healthy: false, overall: "critical" });
  });

  it("status --json says the tunnel's state from the tunnel manager", async () => {
    const tunnel = (t?: Record<string, unknown>) =>
      harness({ tunnel: () => (t ? { address: null, lastError: null, ...t } : undefined) })
        .run("status", ["--json"])
        .then((r) => JSON.parse(r.out).tunnel);
    expect(await tunnel()).toEqual({ state: "off" });
    expect(await tunnel({ state: "off", address: "studio.tunnel.example" })).toEqual({ state: "off" });
    expect(await tunnel({ state: "not_front_door", address: "studio.tunnel.example" })).toEqual({
      state: "off",
    });
    expect(await tunnel({ state: "connected", address: "studio.tunnel.example" })).toEqual({
      state: "connected",
      address: "studio.tunnel.example",
    });
    expect(await tunnel({ state: "starting", address: "studio.tunnel.example" })).toEqual({
      state: "connecting",
      address: "studio.tunnel.example",
    });
    expect(await tunnel({ state: "disconnected" })).toEqual({ state: "connecting" });
    expect(await tunnel({ state: "downloading" })).toEqual({ state: "connecting" });
    expect(await tunnel({ state: "error", lastError: "The tunnel service refused the licence." })).toEqual({
      state: "error",
      lastError: "The tunnel service refused the licence.",
    });
  });

  it("statusTunnel leaves out a stale error once connected", () => {
    expect(
      statusTunnel({ state: "connected", address: "a.example", lastError: "old" } as Parameters<
        typeof statusTunnel
      >[0]),
    ).toEqual({ state: "connected", address: "a.example" });
  });

  it("doctor --json lists every check by id and status, and exits 0 whenever the checks ran", async () => {
    const r = await harness({ critical: true }).run("doctor", ["--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({
      overall: "critical",
      checks: [{ id: "node.disk_free", status: "critical" }],
    });
  });
});
