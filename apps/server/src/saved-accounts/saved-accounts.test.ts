import { accountsTools, findHarness, githubTools, type HarnessCatalogueEntry } from "@turnpanel/api";
import { loadServerConfig } from "@turnpanel/config";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { GITHUB_TOKEN_ENV, GithubAccounts } from "../github/accounts.js";
import { GithubClient } from "../github/client.js";
import { registerGithubTools } from "../github/tools.js";
import { CredentialBroker } from "../harnesses/accounts/broker.js";
import { HarnessAccounts } from "../harnesses/accounts/store.js";
import { FakeLauncher } from "../harnesses/fake-process.js";
import { ToolRegistry } from "../registry/registry.js";
import { PersonSecrets } from "../secrets/person-secrets.js";
import { Database } from "../storage/database.js";
import { FakeFacts, MemoryAudit, seedPeople, session } from "../testing/fakes.js";
import { jobAccounts } from "./jobs.js";
import { accountPorts } from "./ports.js";
import { SavedAccounts } from "./store.js";
import { registerSavedAccountTools } from "./tools.js";

const KEY = Buffer.alloc(32, 9);
const WORK = "ghp_workTokenForATest0123456789abcd";
const HOBBY = "ghp_hobbyTokenForATest0123456789abc";
const USERS: Record<string, { id: number; login: string; name: string | null }> = {
  [WORK]: { id: 101, login: "sam-at-work", name: "Sam Example" },
  [HOBBY]: { id: 202, login: "sam-at-home", name: null },
};
const claude = findHarness("claude-code") as HarnessCatalogueEntry;
const codex = findHarness("codex") as HarnessCatalogueEntry;

const githubFetch: typeof fetch = async (_input, init) => {
  const auth = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
  const user = USERS[auth];
  return new Response(JSON.stringify(user ?? { message: "Bad credentials" }), {
    status: user ? 200 : 401,
    headers: { "content-type": "application/json" },
  });
};

let cluster: Database;
let secrets: PersonSecrets;
let github: GithubAccounts;
let harnessAccounts: HarnessAccounts;
let broker: CredentialBroker;
let saved: SavedAccounts;
let audit: MemoryAudit;
let now: Date;

beforeEach(() => {
  cluster = Database.openMemory("cluster");
  seedPeople(cluster, ["usr_ada", "usr_sam", "usr_priya"]);
  secrets = new PersonSecrets(cluster, KEY);
  github = new GithubAccounts(cluster, secrets);
  harnessAccounts = new HarnessAccounts(cluster, KEY);
  broker = new CredentialBroker({ accounts: harnessAccounts, syncIntervalMs: 60_000 });
  now = new Date("2026-11-01T09:00:00Z");
  saved = new SavedAccounts(cluster, KEY, accountPorts({ harnessAccounts, broker, github }), () => now);
  audit = new MemoryAudit();
});
afterEach(() => cluster.close());

function tools() {
  const defs = [...Object.values(accountsTools), ...Object.values(githubTools)].filter(
    (t): t is typeof accountsTools.accountsList =>
      typeof t === "object" && t !== null && "exposure" in t && "input" in t,
  );
  const registry = new ToolRegistry(
    new Broker(
      new FakeFacts().person("usr_ada", "owner").person("usr_sam", "member").person("usr_priya", "member"),
    ),
    audit,
    defs,
  );
  const config = loadServerConfig({ env: {}, platform: "linux", home: "/home/sam-example" });
  registerGithubTools(registry, {
    accounts: github,
    client: new GithubClient(config, githubFetch),
    savedAccounts: saved,
  });
  registerSavedAccountTools(registry, saved);
  return (who: string, tool: string, input: unknown = {}) =>
    registry.call({ principal: session(who), tool, input }) as Promise<
      accountsTools.AccountsOutput & Record<string, unknown>
    >;
}

const ghToken = (personId: string) => {
  const secret = secrets.list(personId).find((s) => s.name === GITHUB_TOKEN_ENV);
  return secret ? secrets.reveal(secret.id) : undefined;
};
const claudeToken = (personId = "usr_sam") =>
  Buffer.from(harnessAccounts.credential(personId, "claude-code")?.bytes ?? []).toString();
const signInClaude = (token: string, opts: { newAccount?: boolean } = {}) => {
  if (opts.newAccount) saved.stashActive("usr_sam", "claude-code");
  harnessAccounts.saveSignIn({ personId: "usr_sam", harness: "claude-code", credential: Buffer.from(token) });
};

describe("several GitHub accounts", () => {
  it("adds a second account beside the first, and switches which one jobs get", async () => {
    const call = tools();
    await call("usr_sam", "github.useToken", { token: WORK });
    await call("usr_sam", "github.useToken", { token: HOBBY, newAccount: true });

    let list = await call("usr_sam", "accounts.list", { service: "github" });
    expect(list).toMatchObject({ service: "github", label: "GitHub", rotation: false });
    expect(list.items.map((a) => [a.accountLabel, a.active])).toEqual([
      ["sam-at-work", false],
      ["sam-at-home", true],
    ]);
    expect(ghToken("usr_sam")).toBe(HOBBY);
    expect(await call("usr_sam", "github.account")).toMatchObject({ login: "sam-at-home" });

    const work = list.items[0]?.id ?? "";
    list = await call("usr_sam", "accounts.switch", { service: "github", accountId: work });
    expect(list.items.find((a) => a.active)?.accountLabel).toBe("sam-at-work");
    expect(ghToken("usr_sam")).toBe(WORK);
    expect(await call("usr_sam", "github.account")).toMatchObject({
      login: "sam-at-work",
      name: "Sam Example",
    });
    expect(secrets.list("usr_sam").filter((s) => s.name === GITHUB_TOKEN_ENV)).toHaveLength(1);
    expect(audit.actions()).toContain("account.switched");
  });

  it("keeps the accounts not in use sealed, and never returns a token", async () => {
    const call = tools();
    await call("usr_sam", "github.useToken", { token: WORK });
    await call("usr_sam", "github.useToken", { token: HOBBY, newAccount: true });
    const raw = cluster.all<{ credential: Uint8Array | null }>("select credential from saved_accounts");
    expect(raw.some((r) => r.credential !== null)).toBe(true);
    for (const r of raw) expect(Buffer.from(r.credential ?? []).toString("latin1")).not.toContain("ghp_");
    const list = await call("usr_sam", "accounts.list", { service: "github" });
    expect(JSON.stringify(list)).not.toContain("ghp_");
    expect(JSON.stringify(audit.events)).not.toContain("ghp_");
  });

  it("signing in again without newAccount replaces the account in use, as before", async () => {
    const call = tools();
    await call("usr_sam", "github.useToken", { token: WORK });
    await call("usr_sam", "github.useToken", { token: HOBBY });
    const list = await call("usr_sam", "accounts.list", { service: "github" });
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ active: true, accountLabel: "sam-at-home" });
  });

  it("adding an account that is already kept signs it in again rather than keeping it twice", async () => {
    const call = tools();
    await call("usr_sam", "github.useToken", { token: WORK });
    await call("usr_sam", "github.useToken", { token: HOBBY, newAccount: true });
    await call("usr_sam", "github.useToken", { token: WORK, newAccount: true });
    const list = await call("usr_sam", "accounts.list", { service: "github" });
    expect(list.items.map((a) => [a.accountLabel, a.active])).toEqual([
      ["sam-at-work", true],
      ["sam-at-home", false],
    ]);
    expect(ghToken("usr_sam")).toBe(WORK);
  });

  it("names, orders and removes accounts; removing the one in use moves to the next", async () => {
    const call = tools();
    await call("usr_sam", "github.useToken", { token: WORK });
    await call("usr_sam", "github.useToken", { token: HOBBY, newAccount: true });
    let list = await call("usr_sam", "accounts.list", { service: "github" });
    const [work, hobby] = list.items;
    list = await call("usr_sam", "accounts.update", {
      service: "github",
      accountId: hobby?.id,
      name: "Side projects",
      position: 0,
      rotation: false,
    });
    expect(list.items.map((a) => [a.name, a.position, a.rotation])).toEqual([
      ["Side projects", 0, false],
      [null, 1, true],
    ]);

    list = await call("usr_sam", "accounts.remove", { service: "github", accountId: hobby?.id });
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ id: work?.id, active: true, position: 0 });
    expect(ghToken("usr_sam")).toBe(WORK);

    // The last one goes with a sign-out.
    list = await call("usr_sam", "accounts.remove", { service: "github", accountId: work?.id });
    expect(list.items).toEqual([]);
    expect(ghToken("usr_sam")).toBeUndefined();
  });

  it("signing out forgets every account", async () => {
    const call = tools();
    await call("usr_sam", "github.useToken", { token: WORK });
    await call("usr_sam", "github.useToken", { token: HOBBY, newAccount: true });
    await call("usr_sam", "github.signOut");
    expect((await call("usr_sam", "accounts.list", { service: "github" })).items).toEqual([]);
    expect(cluster.all("select id from saved_accounts")).toEqual([]);
  });

  it("are each person's own", async () => {
    const call = tools();
    await call("usr_sam", "github.useToken", { token: WORK });
    await call("usr_sam", "github.useToken", { token: HOBBY, newAccount: true });
    const mine = await call("usr_sam", "accounts.list", { service: "github" });
    expect((await call("usr_priya", "accounts.list", { service: "github" })).items).toEqual([]);
    await expect(
      call("usr_priya", "accounts.switch", { service: "github", accountId: mine.items[0]?.id }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      call("usr_priya", "accounts.remove", { service: "github", accountId: mine.items[0]?.id }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(ghToken("usr_sam")).toBe(HOBBY);
  });

  it("refuses a service whose sign-in can't be moved aside", async () => {
    const call = tools();
    await expect(call("usr_sam", "accounts.list", { service: "pi" })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });
});

describe("several harness accounts", () => {
  it("adds and switches Claude Code accounts; the broker hands each process the one in use", async () => {
    signInClaude("sk-ant-oat01-first-account-token");
    signInClaude("sk-ant-oat01-second-account-token", { newAccount: true });
    let list = saved.list("usr_sam", "claude-code");
    expect(list.items.map((a) => a.active)).toEqual([false, true]);
    expect(claudeToken()).toBe("sk-ant-oat01-second-account-token");

    await saved.switchTo("usr_sam", "claude-code", list.items[0]?.id ?? "");
    list = saved.list("usr_sam", "claude-code");
    expect(list.items.map((a) => a.active)).toEqual([true, false]);
    expect(claudeToken()).toBe("sk-ant-oat01-first-account-token");

    const launcher = new FakeLauncher();
    const wrapped = broker.wrap(launcher, {
      personId: "usr_sam",
      spaceId: "spc_a",
      entry: claude,
      user: "m-sam",
      home: "/homes/m-sam",
    });
    await wrapped.start({ user: "m-sam", argv: ["claude"], cwd: "/work", env: {}, label: "claude" });
    expect(launcher.starts.at(-1)?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-first-account-token");
  });

  it("says when the person switches, renames or removes an account, and not when nothing changed", async () => {
    signInClaude("sk-ant-oat01-first-account-token");
    signInClaude("sk-ant-oat01-second-account-token", { newAccount: true });
    const [first, second] = saved.list("usr_sam", "claude-code").items;
    const changes: string[] = [];
    saved.onChange((c) => changes.push(`${c.personId}/${c.service}`));
    // A listener that throws doesn't stop the change.
    saved.onChange(() => {
      throw new Error("listener failed");
    });
    saved.list("usr_sam", "claude-code");
    expect(changes).toEqual([]);
    await saved.switchTo("usr_sam", "claude-code", first?.id ?? "");
    expect(changes).toEqual(["usr_sam/claude-code"]);
    await saved.switchTo("usr_sam", "claude-code", first?.id ?? "");
    expect(changes).toHaveLength(1);
    saved.update("usr_sam", "claude-code", second?.id ?? "", { name: "Work" });
    await saved.remove("usr_sam", "claude-code", second?.id ?? "");
    expect(changes).toHaveLength(3);
    expect(claudeToken()).toBe("sk-ant-oat01-first-account-token");
  });

  it("moves a Codex file sign-in aside and back, with what running processes refreshed", async () => {
    harnessAccounts.saveSignIn({ personId: "usr_sam", harness: "codex", credential: Buffer.from('{"a":1}') });
    saved.stashActive("usr_sam", "codex");
    harnessAccounts.saveSignIn({ personId: "usr_sam", harness: "codex", credential: Buffer.from('{"b":2}') });
    const list = saved.list("usr_sam", "codex");
    await saved.switchTo("usr_sam", "codex", list.items[0]?.id ?? "");
    expect(Buffer.from(harnessAccounts.credential("usr_sam", "codex")?.bytes ?? []).toString()).toBe(
      '{"a":1}',
    );
    await saved.switchTo("usr_sam", "codex", list.items[1]?.id ?? "");
    expect(Buffer.from(harnessAccounts.credential("usr_sam", "codex")?.bytes ?? []).toString()).toBe(
      '{"b":2}',
    );
    expect(codex.login.credential?.kind).toBe("file");
  });
});

describe("automatic switching", () => {
  const job = (id = "job_1") =>
    ({ id, ownerId: "usr_sam", harness: "claude-code" }) as Parameters<
      ReturnType<ReturnType<typeof jobAccounts>>["limited"]
    >[0];
  const notes: { title: string; body: string }[] = [];
  const forSpace = () =>
    jobAccounts({
      saved,
      notify: (n) => notes.push({ title: n.title, body: n.body }),
      audit: () => {},
    })("spc_a");

  beforeEach(() => {
    notes.length = 0;
    signInClaude("sk-ant-oat01-first-account-token");
    signInClaude("sk-ant-oat01-second-account-token", { newAccount: true });
    const first = saved.list("usr_sam", "claude-code").items[0]?.id ?? "";
    return saved.switchTo("usr_sam", "claude-code", first);
  });

  it("is off by default: a limit changes nothing", async () => {
    const accounts = forSpace();
    expect(accounts.rotates(job(), "harness")).toBe(false);
    expect(await accounts.limited(job(), "harness")).toBeUndefined();
    expect(claudeToken()).toBe("sk-ant-oat01-first-account-token");
    expect(notes).toEqual([]);
  });

  it("moves to the next account and tells the person; when every one ran out it says so and stops", async () => {
    saved.setRotation("usr_sam", "claude-code", true);
    const accounts = forSpace();
    expect(accounts.rotates(job(), "harness")).toBe(true);
    await accounts.starting(job());

    expect(await accounts.limited(job(), "harness")).toEqual({
      kind: "switched",
      label: "Claude Code",
      from: "Account 1",
      to: "Account 2",
    });
    expect(claudeToken()).toBe("sk-ant-oat01-second-account-token");
    expect(notes.at(-1)).toMatchObject({ title: "Switched Claude Code account" });
    expect(saved.list("usr_sam", "claude-code").items[0]?.limitedUntil).not.toBeNull();

    await accounts.starting(job());
    expect(await accounts.limited(job(), "harness")).toEqual({
      kind: "exhausted",
      label: "Claude Code",
      accounts: ["Account 1", "Account 2"],
      // Account 1 is passed over for an hour from 9:00: it is the first free again.
      resumeAt: "2026-11-01T10:00:00.000Z",
    });
    // Nothing goes round again: the account in use stays.
    expect(claudeToken()).toBe("sk-ant-oat01-second-account-token");
    expect(notes.at(-1)?.title).toBe("Every Claude Code account is out of usage");
  });

  it("puts a limit down to the account the job used, even after another job switched", async () => {
    saved.setRotation("usr_sam", "claude-code", true);
    const accounts = forSpace();
    await accounts.starting(job("job_1"));
    await accounts.starting(job("job_2"));
    await accounts.limited(job("job_1"), "harness");
    // job_2 ran on the first account too: the second is already in use, so nothing more changes.
    expect(await accounts.limited(job("job_2"), "harness")).toMatchObject({
      kind: "switched",
      to: "Account 2",
    });
    expect(claudeToken()).toBe("sk-ant-oat01-second-account-token");
  });

  it("says the account in use changed when switching moves it, for the open lists to follow", async () => {
    saved.setRotation("usr_sam", "claude-code", true);
    const changes: { personId: string; service: string }[] = [];
    const stop = saved.onChange((c) => changes.push(c));
    const accounts = forSpace();
    await accounts.starting(job());
    expect(changes).toEqual([]);
    await accounts.limited(job(), "harness");
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.every((c) => c.personId === "usr_sam" && c.service === "claude-code")).toBe(true);
    expect(saved.list("usr_sam", "claude-code").items.find((a) => a.active)?.position).toBe(1);
    // Nothing of an account is in a change: only whose and which service.
    expect(JSON.stringify(changes)).not.toContain("sk-ant");
    stop();
    changes.length = 0;
    await saved.switchTo("usr_sam", "claude-code", saved.list("usr_sam", "claude-code").items[0]?.id ?? "");
    expect(changes).toEqual([]);
  });

  it("passes over accounts left out of switching", async () => {
    saved.setRotation("usr_sam", "claude-code", true);
    const second = saved.list("usr_sam", "claude-code").items[1]?.id ?? "";
    saved.update("usr_sam", "claude-code", second, { rotation: false });
    const accounts = forSpace();
    expect(await accounts.limited(job(), "harness")).toMatchObject({ kind: "exhausted" });
    expect(claudeToken()).toBe("sk-ant-oat01-first-account-token");
  });

  it("at a job's start, moves off an account still out of usage to one whose hold ended", async () => {
    saved.setRotation("usr_sam", "claude-code", true);
    const accounts = forSpace();
    await accounts.starting(job("job_1"));
    // Account 1 runs out at 9:00: Account 2 is put in use.
    await accounts.limited(job("job_1"), "harness");
    now = new Date("2026-11-01T09:30:00Z");
    expect(await accounts.starting(job("job_2"))).toEqual([]);
    // Account 2 runs out at 9:30 too: every account is out, and Account 2 stays in use.
    expect(await accounts.limited(job("job_2"), "harness")).toMatchObject({ kind: "exhausted" });
    expect(claudeToken()).toBe("sk-ant-oat01-second-account-token");
    // At 10:01 Account 1's hold has ended and Account 2's hasn't: the next job starts on Account 1.
    now = new Date("2026-11-01T10:01:00Z");
    expect(await accounts.starting(job("job_3"))).toEqual([
      { kind: "switched", label: "Claude Code", from: "Account 2", to: "Account 1" },
    ]);
    expect(claudeToken()).toBe("sk-ant-oat01-first-account-token");
  });

  it("holds an account until the reset time the harness gave", async () => {
    saved.setRotation("usr_sam", "claude-code", true);
    const accounts = forSpace();
    await accounts.starting(job());
    await accounts.limited(job(), "harness", { resetsAt: "2026-11-01T13:30:00.000Z" });
    expect(saved.list("usr_sam", "claude-code").items[0]?.limitedUntil).toBe("2026-11-01T13:30:00.000Z");
  });

  it("tells the person only when work waits for them, and once for many jobs that find every account out", async () => {
    saved.setRotation("usr_sam", "claude-code", true);
    const accounts = forSpace();
    await accounts.starting(job("job_1"));
    await accounts.starting(job("job_2"));
    // The job carries on by itself on Account 2: the notice in it is enough.
    expect(await accounts.limited(job("job_1"), "harness", { continuing: true })).toMatchObject({
      kind: "switched",
    });
    expect(notes).toEqual([]);
    await accounts.starting(job("job_1"));
    await accounts.starting(job("job_3"));
    expect(await accounts.limited(job("job_1"), "harness", { continuing: true })).toMatchObject({
      kind: "exhausted",
    });
    expect(await accounts.limited(job("job_3"), "harness", { continuing: true })).toMatchObject({
      kind: "exhausted",
    });
    // The job lifecycle owns one combined tree notification, rather than one per account check.
    expect(notes).toEqual([]);
  });

  it("says when a job waiting for usage may go on: at once, or when the first account is free again", async () => {
    saved.setRotation("usr_sam", "claude-code", true);
    const accounts = forSpace();
    expect(accounts.nextFree?.(job())).toBeNull();
    await accounts.starting(job());
    await accounts.limited(job(), "harness", { resetsAt: "2026-11-01T12:00:00.000Z" });
    expect(accounts.nextFree?.(job())).toBeNull();
    await accounts.starting(job());
    await accounts.limited(job(), "harness", { resetsAt: "2026-11-01T11:00:00.000Z" });
    expect(accounts.nextFree?.(job())).toBe("2026-11-01T11:00:00.000Z");
    now = new Date("2026-11-01T11:00:01Z");
    expect(accounts.nextFree?.(job())).toBeNull();
  });

  it("never moves to an account that bills extra usage unless the person allowed it", async () => {
    saved.setRotation("usr_sam", "claude-code", true);
    const accounts = forSpace();
    // A job on Account 2 saw it bill extra usage.
    const [first, second] = saved.list("usr_sam", "claude-code").items;
    await saved.switchTo("usr_sam", "claude-code", second?.id ?? "");
    await accounts.starting(job("job_2"));
    accounts.billsExtra?.(job("job_2"));
    expect(saved.list("usr_sam", "claude-code").items[1]?.billsExtra).toBe(true);
    expect(accounts.mayResume?.(job("job_2"))).toBe(false);
    expect(accounts.mayResume?.({ ...job(), harness: "pi" })).toBe(true);
    await saved.switchTo("usr_sam", "claude-code", first?.id ?? "");

    await accounts.starting(job());
    expect(await accounts.limited(job(), "harness")).toMatchObject({ kind: "exhausted" });
    expect(claudeToken()).toBe("sk-ant-oat01-first-account-token");

    // Allowed: it may be moved to, and the job is told it bills extra.
    saved.setRotation("usr_sam", "claude-code", true, true);
    expect(saved.list("usr_sam", "claude-code").allowPaidUsage).toBe(true);
    expect(accounts.mayResume?.(job())).toBe(true);
    now = new Date("2026-11-01T10:30:00Z");
    await accounts.starting(job());
    expect(await accounts.limited(job(), "harness")).toMatchObject({ kind: "switched", billsExtra: true });
    expect(claudeToken()).toBe("sk-ant-oat01-second-account-token");
    // Turning switching off and on again keeps the choice.
    saved.setRotation("usr_sam", "claude-code", false);
    expect(saved.list("usr_sam", "claude-code").allowPaidUsage).toBe(true);
  });
});
