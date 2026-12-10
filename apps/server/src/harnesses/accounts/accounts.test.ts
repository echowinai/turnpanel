import { findHarness, type HarnessCatalogueEntry } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Database } from "../../storage/database.js";
import { seedPeople } from "../../testing/fakes.js";
import { FakeLauncher, type FakeProcess } from "../fake-process.js";
import type { ProcessLauncher } from "../types.js";
import { CredentialBroker } from "./broker.js";
import { HarnessAccounts } from "./store.js";

const KEY = Buffer.alloc(32, 7);
const codex = findHarness("codex") as HarnessCatalogueEntry;
const claude = findHarness("claude-code") as HarnessCatalogueEntry;
const pi = findHarness("pi") as HarnessCatalogueEntry;
const cursor = findHarness("cursor") as HarnessCatalogueEntry;

const auth = (refreshedAt: string, token: string) =>
  JSON.stringify({
    tokens: { access_token: `${token}-access-0123456789`, refresh_token: `${token}-refresh-0123456789` },
    last_refresh: refreshedAt,
  });

let cluster: Database;
let accounts: HarnessAccounts;
let broker: CredentialBroker;

beforeEach(() => {
  cluster = Database.openMemory("cluster");
  seedPeople(cluster, ["usr_sam", "usr_priya"]);
  accounts = new HarnessAccounts(cluster, KEY);
  broker = new CredentialBroker({ accounts, syncIntervalMs: 60_000 });
});
afterEach(() => cluster.close());

const target = (spaceId: string, entry = codex) => ({
  personId: "usr_priya",
  spaceId,
  entry,
  user: "m-priya",
  home: `/homes/${spaceId}/m-priya`,
});
const file = (spaceId: string) => `/homes/${spaceId}/m-priya/.codex/auth.json`;
const kept = () => Buffer.from(accounts.credential("usr_priya", "codex")?.bytes ?? []).toString();

const start = (launcher: ReturnType<CredentialBroker["wrap"]>, env: Record<string, string> = {}) =>
  launcher.start({ user: "m-priya", argv: ["codex", "app-server"], cwd: "/work", env, label: "codex" });

describe("the account store", () => {
  it("keeps a credential sealed, so the stored bytes never hold it", () => {
    accounts.saveSignIn({
      personId: "usr_priya",
      harness: "claude-code",
      credential: Buffer.from("sk-ant-oat01-example-token-for-a-test"),
    });
    const raw = cluster.get<{ credential: Uint8Array }>("select credential from harness_accounts");
    expect(Buffer.from(raw?.credential ?? []).toString("latin1")).not.toContain("sk-ant-oat01");
    expect(Buffer.from(accounts.credential("usr_priya", "claude-code")?.bytes ?? []).toString()).toBe(
      "sk-ant-oat01-example-token-for-a-test",
    );
    // A sealed copy moved to another person's row doesn't open.
    cluster.run("update harness_accounts set person_id = 'usr_sam'");
    expect(() => accounts.credential("usr_sam", "claude-code")).toThrow("Could not decrypt");
  });

  it("replaces a credential only over the version it was read at", () => {
    const v1 = accounts.saveSignIn({ personId: "usr_priya", harness: "codex", credential: Buffer.from("a") });
    expect(accounts.replaceCredential("usr_priya", "codex", Buffer.from("b"), v1)).toBe(v1 + 1);
    expect(accounts.replaceCredential("usr_priya", "codex", Buffer.from("c"), v1)).toBeUndefined();
    expect(kept()).toBe("b");
  });

  it("tells listeners of a new sign-in, not of a refresh, and a failing listener doesn't undo it", () => {
    const heard: string[] = [];
    accounts.onSignIn(() => {
      throw new Error("listener broke");
    });
    const off = accounts.onSignIn((person, harness) => heard.push(`${person}/${harness}`));
    const v1 = accounts.saveSignIn({ personId: "usr_priya", harness: "codex", credential: Buffer.from("a") });
    accounts.replaceCredential("usr_priya", "codex", Buffer.from("b"), v1);
    expect(heard).toEqual(["usr_priya/codex"]);
    expect(kept()).toBe("b");
    off();
    accounts.saveSignIn({ personId: "usr_priya", harness: "codex", credential: Buffer.from("c") });
    expect(heard).toHaveLength(1);
  });
});

describe("the credential broker", () => {
  it("hands Claude Code its token in the environment and writes nothing", async () => {
    accounts.saveSignIn({
      personId: "usr_priya",
      harness: "claude-code",
      credential: Buffer.from("sk-ant-oat01-tok"),
    });
    const launcher = new FakeLauncher();
    const wrapped = broker.wrap(launcher, target("spc_a", claude));
    await wrapped.start({ user: "m-priya", argv: ["claude"], cwd: "/work", env: { HOME: "/h" }, label: "c" });
    expect(launcher.starts[0]?.env).toEqual({ HOME: "/h", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-tok" });
    expect(launcher.files.size).toBe(0);
    expect(broker.redactions("usr_priya", claude)).toEqual([
      { name: "Claude Code sign-in", value: "sk-ant-oat01-tok" },
    ]);
    // Another person's processes, and a harness with no kept sign-in, get nothing.
    const sam = broker.wrap(launcher, { ...target("spc_a", claude), personId: "usr_sam" });
    await sam.start({ user: "m-sam", argv: ["claude"], cwd: "/work", env: {}, label: "c" });
    expect(launcher.starts[1]?.env).toEqual({});
    expect(broker.wrap(launcher, target("spc_a", pi))).toBe(launcher);
  });

  it("binds Claude allowance reports to the process's launch account through a later switch", async () => {
    let at = new Date("2026-11-04T10:00:00Z");
    accounts = new HarnessAccounts(cluster, KEY, () => at);
    broker = new CredentialBroker({ accounts });
    accounts.saveSignIn({
      personId: "usr_priya",
      harness: "claude-code",
      credential: Buffer.from("sk-ant-oat01-first"),
    });
    const launcher = new FakeLauncher();
    const wrapped = broker.wrap(launcher, target("spc_a", claude));
    const first = await wrapped.start({
      user: "m-priya",
      argv: ["claude"],
      cwd: "/work",
      env: {},
      label: "a",
    });
    at = new Date(at.getTime() + 60_000);
    accounts.saveSignIn({
      personId: "usr_priya",
      harness: "claude-code",
      credential: Buffer.from("sk-ant-oat01-second"),
    });
    const second = await wrapped.start({
      user: "m-priya",
      argv: ["claude"],
      cwd: "/work",
      env: {},
      label: "b",
    });
    expect(first.usageAccountGeneration).toBe("2026-11-04T10:00:00.000Z");
    expect(second.usageAccountGeneration).toBe("2026-11-04T10:01:00.000Z");
    expect(launcher.starts.map((s) => s.env.CLAUDE_CODE_OAUTH_TOKEN)).toEqual([
      "sk-ant-oat01-first",
      "sk-ant-oat01-second",
    ]);
    for (const process of launcher.processes) process.exit(0);
  });

  it("writes Codex's file before a process, keeps a refreshed copy after it, and removes the file", async () => {
    accounts.saveSignIn({
      personId: "usr_priya",
      harness: "codex",
      credential: Buffer.from(auth("2026-10-20T00:00:00Z", "first")),
    });
    const launcher = new FakeLauncher();
    let seenAtStart: string | undefined;
    launcher.prepare = (_p, s) => {
      seenAtStart = launcher.files.get(file("spc_a"))?.text;
      expect(s.env.CODEX_HOME).toBeUndefined();
    };
    const proc = (await start(broker.wrap(launcher, target("spc_a")))) as FakeProcess;
    expect(seenAtStart).toBe(auth("2026-10-20T00:00:00Z", "first"));
    expect(launcher.files.get(file("spc_a"))).toMatchObject({ mode: 0o600, user: "m-priya" });
    // Codex refreshes its token while it runs.
    launcher.files.set(file("spc_a"), {
      text: auth("2026-10-27T09:00:00Z", "second"),
      mode: 0o600,
      user: "m-priya",
    });
    proc.exit(0);
    await vi.waitFor(() => expect(launcher.files.has(file("spc_a"))).toBe(false));
    expect(kept()).toBe(auth("2026-10-27T09:00:00Z", "second"));
    expect(broker.redactions("usr_priya", codex).map((r) => r.value)).toEqual([
      "second-access-0123456789",
      "second-refresh-0123456789",
    ]);
  });

  it("after a switch of account, never keeps what a process of the account before writes back", async () => {
    accounts.saveSignIn({
      personId: "usr_priya",
      harness: "codex",
      credential: Buffer.from(auth("2026-10-20T00:00:00Z", "old")),
    });
    const launcher = new FakeLauncher();
    const wrapped = broker.wrap(launcher, target("spc_a"));
    const before = (await start(wrapped)) as FakeProcess;
    // The person switches to another account while it runs.
    await broker.exclusive("usr_priya", codex, async () => {
      accounts.saveSignIn({
        personId: "usr_priya",
        harness: "codex",
        credential: Buffer.from(auth("2026-10-21T00:00:00Z", "new")),
      });
    });
    const after = (await start(wrapped)) as FakeProcess;
    expect(launcher.files.get(file("spc_a"))?.text).toBe(auth("2026-10-21T00:00:00Z", "new"));
    // The old process refreshes its own account's token into the shared file, and ends.
    launcher.files.set(file("spc_a"), {
      text: auth("2026-10-29T00:00:00Z", "old"),
      mode: 0o600,
      user: "m-priya",
    });
    before.exit(0);
    await vi.waitFor(() =>
      expect(launcher.files.get(file("spc_a"))?.text).toBe(auth("2026-10-21T00:00:00Z", "new")),
    );
    expect(kept()).toBe(auth("2026-10-21T00:00:00Z", "new"));
    after.exit(0);
    await vi.waitFor(() => expect(launcher.files.has(file("spc_a"))).toBe(false));
    expect(kept()).toBe(auth("2026-10-21T00:00:00Z", "new"));
  });

  it("gives Cursor the person's one sign-in in a VM and on a Mac, each where Cursor reads it there", async () => {
    const signIn = JSON.stringify({
      accessToken: "cursor-access-0123456789",
      refreshToken: "cursor-refresh-0123456789",
    });
    accounts.saveSignIn({ personId: "usr_priya", harness: "cursor", credential: Buffer.from(signIn) });
    const onMac = new CredentialBroker({
      accounts,
      platformOf: (spaceId) => (spaceId === "spc_computer" ? "darwin" : "linux"),
    });
    for (const [spaceId, path] of [
      ["spc_vm", "/homes/spc_vm/m-priya/.config/cursor/auth.json"],
      ["spc_computer", "/homes/spc_computer/m-priya/.cursor/auth.json"],
    ] as const) {
      const launcher = new FakeLauncher();
      let seen: { text?: string; store?: string } = {};
      launcher.prepare = (_p, s) => {
        seen = { text: launcher.files.get(path)?.text, store: s.env.AGENT_CLI_CREDENTIAL_STORE };
      };
      const proc = (await start(onMac.wrap(launcher, target(spaceId, cursor)))) as FakeProcess;
      // Its file store, not the Mac's keychain, so the copy TurnPanel writes is the one Cursor uses.
      expect(seen).toEqual({ text: signIn, store: "file" });
      proc.exit(0);
      await vi.waitFor(() => expect(launcher.files.has(path)).toBe(false));
    }
  });

  it("leaves a home alone when the person has nothing kept", async () => {
    const launcher = new FakeLauncher();
    launcher.files.set(file("spc_a"), { text: "theirs", mode: 0o600, user: "m-priya" });
    const proc = (await start(broker.wrap(launcher, target("spc_a")))) as FakeProcess;
    proc.exit(0);
    await new Promise((r) => setTimeout(r, 20));
    expect(launcher.files.get(file("spc_a"))?.text).toBe("theirs");
    expect(accounts.credential("usr_priya", "codex")).toBeUndefined();
  });

  it("copies in and out one at a time per person, and gives a refresh in one space to the others", async () => {
    accounts.saveSignIn({
      personId: "usr_priya",
      harness: "codex",
      credential: Buffer.from(auth("2026-10-20T00:00:00Z", "first")),
    });
    // Two spaces' launchers whose writes take a while, recording when each copy starts and ends.
    const order: string[] = [];
    const slow = (name: string) => {
      const l = new FakeLauncher();
      const write = l.writeFile.bind(l);
      l.writeFile = async (opts) => {
        order.push(`${name} write`);
        await new Promise((r) => setTimeout(r, 30));
        await write(opts);
        order.push(`${name} written`);
      };
      return l;
    };
    const a = slow("a");
    const b = slow("b");
    const [pa, pb] = (await Promise.all([
      start(broker.wrap(a, target("spc_a"))),
      start(broker.wrap(b, target("spc_b"))),
    ])) as FakeProcess[];
    // Never two copies at once: each write finishes before the next begins.
    expect(order).toEqual(["a write", "a written", "b write", "b written"]);
    expect(a.processes).toHaveLength(1);
    expect(b.processes).toHaveLength(1);

    // Codex in space A refreshes; when it ends, B's running Codex is given the new copy.
    a.files.set(file("spc_a"), {
      text: auth("2026-10-27T09:00:00Z", "second"),
      mode: 0o600,
      user: "m-priya",
    });
    pa?.exit(0);
    await vi.waitFor(() =>
      expect(b.files.get(file("spc_b"))?.text).toBe(auth("2026-10-27T09:00:00Z", "second")),
    );
    expect(kept()).toBe(auth("2026-10-27T09:00:00Z", "second"));
    expect(a.files.has(file("spc_a"))).toBe(false);

    // A third process in B finds B's copy as it is and doesn't write over it.
    const before = order.length;
    const pc = (await start(broker.wrap(b, target("spc_b")))) as FakeProcess;
    expect(order.length).toBe(before);
    pb?.exit(0);
    await new Promise((r) => setTimeout(r, 20));
    // B's file stays while its other process runs, and goes with the last one.
    expect(b.files.has(file("spc_b"))).toBe(true);
    pc.exit(0);
    await vi.waitFor(() => expect(b.files.has(file("spc_b"))).toBe(false));
  });

  it("keeps the newer copy when two spaces refreshed, by the harness's own refresh time", async () => {
    accounts.saveSignIn({
      personId: "usr_priya",
      harness: "codex",
      credential: Buffer.from(auth("2026-10-20T00:00:00Z", "first")),
    });
    const a = new FakeLauncher();
    const b = new FakeLauncher();
    const pa = (await start(broker.wrap(a, target("spc_a")))) as FakeProcess;
    const pb = (await start(broker.wrap(b, target("spc_b")))) as FakeProcess;
    a.files.set(file("spc_a"), { text: auth("2026-10-27T10:00:00Z", "newer"), mode: 0o600, user: "m-priya" });
    b.files.set(file("spc_b"), { text: auth("2026-10-27T08:00:00Z", "older"), mode: 0o600, user: "m-priya" });
    pb.exit(0);
    await vi.waitFor(() => expect(kept()).toBe(auth("2026-10-27T10:00:00Z", "newer")));
    pa.exit(0);
    await vi.waitFor(() => expect(a.files.has(file("spc_a"))).toBe(false));
    expect(kept()).toBe(auth("2026-10-27T10:00:00Z", "newer"));
  });

  it("says where it looked when a sign-in left no file, and why when it can't read one", async () => {
    const quick = new CredentialBroker({ accounts, captureWaitMs: 30 });
    const launcher = new FakeLauncher();
    expect(
      await quick.capture(launcher, target("spc_a"), null, "/homes/spc_a/m-priya/.turnpanel-login/codex"),
    ).toEqual({
      kept: false,
      path: "~/.turnpanel-login/codex/.codex/auth.json",
      problem: "missing",
      waitedMs: 30,
    });
    launcher.files.set(file("spc_a"), {
      text: auth("2026-10-27T10:00:00Z", "fresh"),
      mode: 0o600,
      user: "m-priya",
    });
    launcher.readFile = async () => {
      throw new Error("permission denied");
    };
    expect(await quick.capture(launcher, target("spc_a"), null, "/homes/spc_a/m-priya")).toEqual({
      kept: false,
      path: "~/.codex/auth.json",
      problem: "unreadable",
      detail: "permission denied",
    });
    const blind: ProcessLauncher = {
      start: launcher.start.bind(launcher),
      writeFile: launcher.writeFile.bind(launcher),
    };
    expect(await quick.capture(blind, target("spc_a"), null, "/homes/spc_a/m-priya")).toMatchObject({
      kept: false,
      problem: "unsupported",
    });
    expect(accounts.credential("usr_priya", "codex")).toBeUndefined();
  });

  it("waits for a sign-in file the harness is still writing", async () => {
    const launcher = new FakeLauncher();
    setTimeout(() => {
      launcher.files.set(file("spc_a"), { text: "", mode: 0o600, user: "m-priya" });
    }, 20);
    setTimeout(() => {
      launcher.files.set(file("spc_a"), {
        text: auth("2026-10-27T10:00:00Z", "late"),
        mode: 0o600,
        user: "m-priya",
      });
    }, 80);
    const slow = new CredentialBroker({ accounts, captureWaitMs: 2_000 });
    expect(await slow.capture(launcher, target("spc_a"), null, "/homes/spc_a/m-priya")).toMatchObject({
      kept: true,
    });
    expect(kept()).toBe(auth("2026-10-27T10:00:00Z", "late"));
  });

  it("keeps what a sign-in wrote, and removes the copies after a sign-out", async () => {
    const launcher = new FakeLauncher();
    launcher.files.set(file("spc_a"), {
      text: auth("2026-10-27T10:00:00Z", "fresh"),
      mode: 0o600,
      user: "m-priya",
    });
    expect(await broker.capture(launcher, target("spc_a"), "ChatGPT", "/homes/spc_a/m-priya")).toEqual({
      kept: true,
      path: "~/.codex/auth.json",
    });
    expect(kept()).toBe(auth("2026-10-27T10:00:00Z", "fresh"));
    expect(accounts.get("usr_priya", "codex")).toMatchObject({ state: "signed_in", accountLabel: "ChatGPT" });
    expect(launcher.files.has(file("spc_a"))).toBe(false);

    const proc = (await start(broker.wrap(launcher, target("spc_a")))) as FakeProcess;
    expect(launcher.files.has(file("spc_a"))).toBe(true);
    accounts.remove("usr_priya", "codex");
    await broker.signedOut("usr_priya", codex);
    proc.exit(0);
    await vi.waitFor(() => expect(launcher.files.has(file("spc_a"))).toBe(false));
    expect(accounts.credential("usr_priya", "codex")).toBeUndefined();
  });
});
