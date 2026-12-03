import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError, githubTools } from "@turnpanel/api";
import { loadHostEnvironment, loadServerConfig } from "@turnpanel/config";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import type { AppEnv } from "../http/app.js";
import { ToolRegistry } from "../registry/registry.js";
import { SavedAccounts } from "../saved-accounts/store.js";
import { PersonSecrets } from "../secrets/person-secrets.js";
import { createRedactor } from "../secrets/redact.js";
import { Database } from "../storage/database.js";
import { FakeFacts, MemoryAudit, seedPeople, session } from "../testing/fakes.js";
import { GITHUB_TOKEN_ENV, GithubAccounts, gitEnvFor, githubIdentity } from "./accounts.js";
import { GithubClient } from "./client.js";
import { mountGithubCredential } from "./credential-route.js";
import { registerGithubTools } from "./tools.js";

const TOKEN = "ghp_exampleTokenForATest0123456789";

/** A stand-in for api.github.com: knows one token. */
class FakeGithub {
  requests: { url: string; auth: string | null }[] = [];
  tokens = new Map([[TOKEN, { id: 4242, login: "sam-example", name: "Sam Example" }]]);

  fetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    this.requests.push({ url, auth: headers.get("authorization") });
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url === "https://api.github.com/user") {
      const user = this.tokens.get(headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
      return user ? json(200, user) : json(401, { message: "Bad credentials" });
    }
    return json(404, {});
  };
}

let cluster: Database;
let secrets: PersonSecrets;
let accounts: GithubAccounts;
let audit: MemoryAudit;
let github: FakeGithub;

function setup(
  env: Record<string, string> = {},
  savedAccounts?: SavedAccounts,
  forgetCli?: (personId: string, secretId: string) => void,
) {
  const registry = new ToolRegistry(
    new Broker(
      new FakeFacts()
        .person("usr_ada", "owner")
        .person("usr_priya", "member")
        .person("usr_sam", "member")
        .space("spc_alpha")
        .member("usr_sam", "spc_alpha", "member")
        .member("usr_priya", "spc_alpha", "member"),
    ),
    audit,
    Object.values(githubTools).filter(
      (t): t is typeof githubTools.githubUseToken => typeof t === "object" && t !== null && "exposure" in t,
    ),
  );
  const config = loadServerConfig({ env, platform: "linux", home: "/home/sam-example" });
  registerGithubTools(registry, {
    accounts,
    client: new GithubClient(config, github.fetch),
    savedAccounts,
    ...(forgetCli ? { forgetCli } : {}),
  });
  const call = (who: string, tool: string, input: unknown = {}) =>
    registry.call({ principal: session(who), tool, input }) as Promise<Record<string, unknown>>;
  return Object.assign(call, { registry });
}

beforeEach(() => {
  cluster = Database.openMemory("cluster");
  seedPeople(cluster, ["usr_ada", "usr_priya", "usr_sam"]);
  secrets = new PersonSecrets(cluster, Buffer.alloc(32, 9));
  accounts = new GithubAccounts(cluster, secrets);
  audit = new MemoryAudit();
  github = new FakeGithub();
});
afterEach(() => cluster.close());

describe("signing in with a token", () => {
  it("checks the token with GitHub, then keeps it as the person's GH_TOKEN for every space", async () => {
    const call = setup();
    await expect(
      call("usr_sam", "github.useToken", { token: "ghp_notARealTokenAtAll000000" }),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("didn't accept that token"),
    });
    expect(secrets.list("usr_sam")).toEqual([]);

    expect(await call("usr_sam", "github.useToken", { token: ` ${TOKEN}\n` })).toEqual({
      login: "sam-example",
    });
    expect(github.requests.at(-1)?.auth).toBe(`Bearer ${TOKEN}`);
    const [secret] = secrets.list("usr_sam");
    expect(secret).toMatchObject({ name: GITHUB_TOKEN_ENV, binding: { mode: "env", env: "GH_TOKEN" } });
    expect(secrets.reveal(secret?.id ?? "")).toBe(TOKEN);
    expect(await call("usr_sam", "github.account")).toMatchObject({
      signedIn: true,
      login: "sam-example",
      name: "Sam Example",
      unavailable: null,
    });
    expect(audit.actions()).toContain("github.signed_in");
    expect(JSON.stringify(audit.events)).not.toContain(TOKEN);
  });

  it("replaces a GH_TOKEN the person set themselves", async () => {
    secrets.put({
      personId: "usr_sam",
      name: "GH_TOKEN",
      value: "old",
      binding: { mode: "env", env: "GH_TOKEN" },
    });
    const call = setup();
    await call("usr_sam", "github.useToken", { token: TOKEN });
    expect(secrets.list("usr_sam")).toHaveLength(1);
    expect(secrets.reveal(secrets.list("usr_sam")[0]?.id ?? "")).toBe(TOKEN);
  });

  it("can't reach GitHub while air-gapped", async () => {
    const call = setup({ TURNPANEL_AIR_GAP: "on" });
    expect((await call("usr_sam", "github.account")).unavailable).toContain("air-gapped");
    await expect(call("usr_sam", "github.useToken", { token: TOKEN })).rejects.toMatchObject({
      code: "unavailable_in_air_gap",
    });
    expect(github.requests).toEqual([]);
  });
});

describe("the account and signing out", () => {
  it("shows an admin that someone is signed in, never as whom, and lets them remove it", async () => {
    const call = setup();
    await call("usr_sam", "github.useToken", { token: TOKEN });
    expect(await call("usr_ada", "github.account", { personId: "usr_sam" })).toMatchObject({
      signedIn: true,
      login: null,
      name: null,
    });
    await expect(call("usr_priya", "github.account", { personId: "usr_sam" })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(call("usr_priya", "github.signOut", { personId: "usr_sam" })).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(await call("usr_ada", "github.signOut", { personId: "usr_sam" })).toEqual({ signedOut: true });
    expect(secrets.list("usr_sam")).toEqual([]);
    expect(audit.events.find((e) => e.action === "github.signed_out")?.details).toEqual({
      personId: "usr_sam",
    });
    await expect(call("usr_sam", "github.signOut")).rejects.toMatchObject({ code: "not_found" });
  });

  it("hands the signed-in person's token to their own processes, and nothing once they sign out", async () => {
    const call = setup();
    expect(accounts.token("usr_sam")).toBeUndefined();
    await call("usr_sam", "github.useToken", { token: TOKEN });
    expect(accounts.token("usr_sam")?.value).toBe(TOKEN);
    expect(accounts.token("usr_priya")).toBeUndefined();
    secrets.delete(secrets.list("usr_sam")[0]?.id ?? "");
    expect(accounts.token("usr_sam")).toBeUndefined();
  });

  it("counts a person who deleted their GH_TOKEN secret as signed out", async () => {
    const call = setup();
    await call("usr_sam", "github.useToken", { token: TOKEN });
    secrets.delete(secrets.list("usr_sam")[0]?.id ?? "");
    expect((await call("usr_sam", "github.account")).signedIn).toBe(false);
    expect(accounts.get("usr_sam")).toBeUndefined();
  });
});

describe("git in a job", () => {
  it("adds nothing without a GitHub token", () => {
    expect(gitEnvFor({ PATH: "/usr/bin" })).toEqual({});
  });

  it("appends to git config a secret already set through the environment", () => {
    const out = gitEnvFor(
      { GH_TOKEN: TOKEN, GIT_CONFIG_COUNT: "1" },
      { name: "Sam", email: "s@example.org" },
    );
    expect(out.GIT_CONFIG_COUNT).toBe("5");
    expect(out.GIT_CONFIG_KEY_1).toBe("credential.https://github.com.helper");
    expect(out.GIT_CONFIG_VALUE_1).toBe("");
    expect(out.GIT_CONFIG_KEY_4).toBe("user.email");
    expect(out).not.toHaveProperty("GIT_CONFIG_KEY_0");
  });

  it("commits as the account's no-reply address", () => {
    expect(
      githubIdentity({
        personId: "usr_sam",
        githubId: 4242,
        login: "sam-example",
        name: null,
        scopes: null,
        expiresAt: null,
        signedInAt: "",
      }),
    ).toEqual({ name: "sam-example", email: "4242+sam-example@users.noreply.github.com" });
  });

  it("answers git's credential request with the token, ahead of the home's own helper", () => {
    let hasGit = true;
    try {
      execFileSync("git", ["--version"], { stdio: "ignore" });
    } catch {
      hasGit = false;
    }
    if (!hasGit) return;
    const home = mkdtempSync(join(tmpdir(), "tp-github-"));
    try {
      execFileSync("git", [
        "config",
        "--file",
        join(home, ".gitconfig"),
        "credential.helper",
        "!echo password=wrong",
      ]);
      const jobEnv = { GH_TOKEN: TOKEN };
      const out = execFileSync("git", ["credential", "fill"], {
        input: "protocol=https\nhost=github.com\n\n",
        env: {
          PATH: loadHostEnvironment().PATH ?? "",
          HOME: home,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
          ...jobEnv,
          ...gitEnvFor(jobEnv, { name: "Sam Example", email: "4242+sam-example@users.noreply.github.com" }),
        },
      }).toString();
      expect(out).toContain("username=x-access-token");
      expect(out).toContain(`password=${TOKEN}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("live native credential delivery", () => {
  it("reads the current member token on every request, including connection, rotation and removal", async () => {
    const call = setup();
    const app = new Hono<AppEnv>();
    app.onError((err, c) => c.json({ message: err.message }, ApiError.from(err).status as 401));
    let person = "usr_sam";
    app.use("*", async (c, next) => {
      c.set("principal", { ...session(person), caller: "job", spaces: ["spc_alpha"], jobId: "job_example" });
      c.set("requestId", "req_example");
      await next();
    });
    mountGithubCredential(app, {
      registry: call.registry,
      accounts,
      client: new GithubClient(loadServerConfig()),
    });
    const read = () => app.request("/api/v1/github/credential", { method: "POST", body: "{}" });
    expect((await read()).status).toBe(401);
    await call("usr_sam", "github.useToken", { token: TOKEN });
    const connected = await read();
    expect(connected.headers.get("cache-control")).toBe("no-store");
    expect(await connected.json()).toEqual({ token: TOKEN });
    const second = "ghp_fictionalRotatedToken0123456789";
    accounts.save({
      personId: "usr_sam",
      token: second,
      user: { id: 4242, login: "sam-example", name: null },
    });
    expect(await (await read()).json()).toEqual({ token: second });
    person = "usr_priya";
    expect((await read()).status).toBe(401);
    person = "usr_sam";
    const status = await call("usr_sam", "github.account");
    expect(status).toMatchObject({ scopes: null, expiresAt: null, availableInJob: true });
    expect(JSON.stringify(status)).not.toContain(second);
    await call("usr_sam", "github.signOut");
    expect((await read()).status).toBe(401);
    expect(accounts.redactions("usr_sam").map((r) => r.value)).toContain(second);
  });

  it("captures reported scopes and expiry and warns precisely", async () => {
    const client = new GithubClient(
      loadServerConfig(),
      async () =>
        new Response(JSON.stringify({ id: 4242, login: "sam-example", name: null }), {
          headers: {
            "x-oauth-scopes": "read:org, workflow",
            "github-authentication-token-expiration": "2027-01-01 00:00:00 UTC",
          },
        }),
    );
    const user = await client.user(TOKEN);
    accounts.save({ personId: "usr_sam", token: TOKEN, user });
    const status = await setup()("usr_sam", "github.account");
    expect(status.scopes).toEqual(["read:org", "workflow"]);
    expect(status.expiresAt).toBe("2027-01-01 00:00:00 UTC");
    expect(status.warnings).toEqual(["Token is missing repo; operations requiring it may fail."]);
  });
});

it("offers safe status to the job, enforces membership and never offers token submission", async () => {
  const { registry } = setup();
  const principal = {
    ...session("usr_sam"),
    caller: "job" as const,
    jobId: "job_example",
    spaces: ["spc_alpha"],
  };
  expect(registry.visibleTo(principal, "spc_alpha").map((t) => t.name)).toContain("github.status");
  expect(registry.visibleTo(principal, "spc_alpha").map((t) => t.name)).not.toContain("github.useToken");
  expect(await registry.call({ principal, tool: "github.status", input: {} })).toMatchObject({
    signedIn: false,
    availableInJob: false,
  });
  accounts.save({
    personId: "usr_sam",
    token: TOKEN,
    user: { id: 4242, login: "sam-example", name: null, scopes: ["repo"], expiresAt: "2027-01-01" },
  });
  const status = await registry.call({ principal, tool: "github.status", input: {} });
  expect(status).toMatchObject({
    login: "sam-example",
    scopes: ["repo"],
    expiresAt: "2027-01-01",
    availableInJob: true,
  });
  expect(JSON.stringify(status)).not.toContain(TOKEN);
  await expect(
    registry.call({ principal: { ...principal, spaces: ["spc_removed"] }, tool: "github.status", input: {} }),
  ).rejects.toMatchObject({ code: "not_found" });
  accounts.remove("usr_sam");
  expect(createRedactor(accounts.redactions("usr_sam")).redactText(TOKEN).text).toBe("‹secret:GH_TOKEN›");
});

it("selects the member's saved repository-owner account without switching the active account", async () => {
  const saved = new SavedAccounts(cluster, Buffer.alloc(32, 9), (service) =>
    service === "github"
      ? {
          label: "GitHub",
          read: (personId) => {
            const c = accounts.current(personId);
            return c
              ? { bytes: Buffer.from(c.token), accountLabel: c.user.login, meta: { ...c.user } }
              : undefined;
          },
          write: (personId, c) => {
            accounts.save({
              personId,
              token: Buffer.from(c.bytes).toString(),
              user: { id: Number(c.meta?.id), login: String(c.meta?.login), name: null },
            });
          },
          clear: (personId) => {
            accounts.remove(personId);
          },
        }
      : undefined,
  );
  const call = setup({}, saved);
  await call("usr_sam", "github.useToken", { token: TOKEN });
  const otherToken = "ghp_fictionalOtherAccount0123456789";
  github.tokens.set(otherToken, { id: 5252, login: "sam-hobby", name: "Sam Example" });
  await call("usr_sam", "github.useToken", { token: otherToken, newAccount: true });
  const app = new Hono<AppEnv>();
  app.onError((err, c) => c.json({ message: err.message }, ApiError.from(err).status as 401));
  app.use("*", async (c, next) => {
    c.set("principal", { ...session("usr_sam"), caller: "job", spaces: ["spc_alpha"], jobId: "job_example" });
    await next();
  });
  mountGithubCredential(app, {
    registry: call.registry,
    accounts,
    client: new GithubClient(
      loadServerConfig(),
      async (_url, init) =>
        new Response(null, {
          status: new Headers(init?.headers).get("authorization") === `Bearer ${TOKEN}` ? 200 : 404,
        }),
    ),
    savedAccounts: saved,
    audit,
  });
  const response = await app.request("/api/v1/github/credential", {
    method: "POST",
    body: JSON.stringify({ host: "github.com", owner: "sam-example" }),
  });
  expect(await response.json()).toEqual({ token: TOKEN });
  const org = await app.request("/api/v1/github/credential", {
    method: "POST",
    body: JSON.stringify({ host: "github.com", owner: "fictional-org", repository: "fictional-org/private" }),
  });
  expect(await org.json()).toEqual({ token: TOKEN });
  expect(accounts.current("usr_sam")?.user.login).toBe("sam-hobby");
  expect(JSON.stringify(audit.events)).not.toContain(TOKEN);
  const wrongHost = await app.request("/api/v1/github/credential", {
    method: "POST",
    body: JSON.stringify({ host: "unrelated.example" }),
  });
  expect(wrongHost.status).toBe(403);
});

it("fetches avatars through the configured host policy, refusing foreign hosts and air-gap", async () => {
  const requests: string[] = [];
  const fetchAvatar: typeof fetch = async (input) => {
    requests.push(String(input));
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
  };
  const client = new GithubClient(loadServerConfig(), fetchAvatar);
  expect((await client.avatar("https://avatars.githubusercontent.com/u/4242")).bytes).toEqual(
    Buffer.from([1, 2, 3]),
  );
  await expect(client.avatar("https://unrelated.example/private")).rejects.toThrow("Unconfigured");
  expect(requests).toHaveLength(1);
  const offline = new GithubClient(loadServerConfig({ env: { TURNPANEL_AIR_GAP: "on" } }), fetchAvatar);
  await expect(offline.avatar("https://avatars.githubusercontent.com/u/4242")).rejects.toThrow(
    "switched off",
  );
  expect(requests).toHaveLength(1);
});

it("forgets auxiliary CLI state when the legacy token API replaces a device default", async () => {
  const secret = secrets.put({
    personId: "usr_sam",
    name: "github.cli.github.com.4242",
    value: "fictional-cli-state",
    binding: { mode: "broker" },
  }).row;
  accounts.save({
    personId: "usr_sam",
    token: TOKEN,
    user: { id: 4242, login: "sam-example", name: null, method: "device", cliSecretId: secret.id },
  });
  const saved = new SavedAccounts(cluster, Buffer.alloc(32, 9), () => ({
    label: "GitHub",
    read: (personId) => {
      const current = accounts.current(personId);
      return current
        ? { bytes: Buffer.from(current.token), accountLabel: current.user.login, meta: { ...current.user } }
        : undefined;
    },
    write: () => {},
    clear: () => {},
  }));
  const call = setup({}, saved, (_personId, id) => secrets.delete(id));
  await call("usr_sam", "github.useToken", { token: TOKEN });
  expect(secrets.get(secret.id)).toBeUndefined();
  expect(accounts.current("usr_sam")?.user.method).toBe("token");
});
