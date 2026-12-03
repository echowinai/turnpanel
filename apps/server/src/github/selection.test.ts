import { type AnyTool, ApiError, githubTools } from "@turnpanel/api";
import { loadServerConfig } from "@turnpanel/config";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import type { AppEnv } from "../http/app.js";
import { ToolRegistry } from "../registry/registry.js";
import { SavedAccounts } from "../saved-accounts/store.js";
import { PersonSecrets } from "../secrets/person-secrets.js";
import { Database } from "../storage/database.js";
import { FakeFacts, jobToken, MemoryAudit, seedPeople, session } from "../testing/fakes.js";
import { GithubAccounts } from "./accounts.js";
import { GithubClient, type GithubUser } from "./client.js";
import { mountGithubCredential } from "./credential-route.js";
import { GithubSelections } from "./selection.js";
import { registerGithubTools } from "./tools.js";

const WORK = "ghp_fictionalWorkToken0123456789";
const PERSONAL = "ghp_fictionalPersonalToken0123456789";
let db: Database;
let secrets: PersonSecrets;
let accounts: GithubAccounts;
let saved: SavedAccounts;
let selections: GithubSelections;
let registry: ToolRegistry;
let facts: FakeFacts;
let audit: MemoryAudit;
const user = (id: number, login: string): GithubUser => ({
  id,
  login,
  name: null,
  scopes: ["repo"],
  host: "github.com",
  method: "token",
});

beforeEach(() => {
  db = Database.openMemory("cluster");
  seedPeople(db, ["usr_owner", "usr_sam", "usr_priya"]);
  db.run(
    "insert into nodes (id,name,public_key,cert_fingerprint,platform,arch,joined_at) values ('node_test','Test','key','fp','linux','arm64','2026-11-01')",
  );
  for (const id of ["spc_alpha", "spc_beta"])
    db.run(
      "insert into spaces (id,name,kind,home_node_id,created_at) values (?,?,'regular','node_test','2026-11-01')",
      [id, id],
    );
  secrets = new PersonSecrets(db, Buffer.alloc(32, 3));
  accounts = new GithubAccounts(db, secrets);
  saved = new SavedAccounts(db, Buffer.alloc(32, 3), (service) =>
    service === "github"
      ? {
          label: "GitHub",
          read: (personId) => {
            const current = accounts.current(personId);
            return current
              ? {
                  bytes: Buffer.from(current.token),
                  accountLabel: current.user.login,
                  meta: { ...current.user },
                }
              : undefined;
          },
          write: (personId, c) => {
            accounts.save({
              personId,
              token: Buffer.from(c.bytes).toString(),
              user: c.meta as unknown as GithubUser,
            });
          },
          clear: (personId) => {
            accounts.remove(personId);
          },
        }
      : undefined,
  );
  selections = new GithubSelections(db, accounts, saved);
  facts = new FakeFacts()
    .person("usr_owner", "owner")
    .person("usr_sam", "member")
    .person("usr_priya", "member");
  for (const id of ["spc_alpha", "spc_beta"])
    facts.space(id).member("usr_sam", id, "member").member("usr_priya", id, "member");
  audit = new MemoryAudit();
  const definitions = (Object.values(githubTools) as unknown[]).filter(
    (t): t is AnyTool => typeof t === "object" && t !== null && "exposure" in t,
  );
  registry = new ToolRegistry(new Broker(facts), audit, definitions);
  registerGithubTools(registry, {
    accounts,
    savedAccounts: saved,
    selections,
    client: new GithubClient(loadServerConfig()),
  });
});
afterEach(() => db.close());

function connectTwo() {
  accounts.save({ personId: "usr_sam", token: WORK, user: user(11, "sam-work") });
  saved.stashActive("usr_sam", "github");
  accounts.save({ personId: "usr_sam", token: PERSONAL, user: user(22, "sam-personal") });
  return saved.list("usr_sam", "github").items;
}
const call = (personId: string, space: string, tool: string, input: unknown = {}) =>
  registry.call({ principal: session(personId), space, tool, input });

it("migrates an existing PAT into the account list without rewriting a byte of its secret", async () => {
  const { row } = secrets.put({
    personId: "usr_sam",
    name: "GH_TOKEN",
    value: WORK,
    binding: { mode: "env", env: "GH_TOKEN" },
  });
  db.run(
    "insert into github_accounts (person_id,secret_id,github_id,login,name,signed_in_at) values (?,?,11,'sam-work',null,'2026-11-01')",
    ["usr_sam", row.id],
  );
  const before = db.get("select ciphertext,nonce from person_secrets where id = ?", [row.id]);
  expect(await call("usr_sam", "spc_alpha", "github.accounts")).toMatchObject({
    items: [{ login: "sam-work", method: "token", active: true }],
  });
  expect(db.get("select ciphertext,nonce from person_secrets where id = ?", [row.id])).toEqual(before);
  expect(accounts.token("usr_sam")).toEqual({ secretId: row.id, value: WORK });
  expect(selections.get("spc_alpha", "usr_sam")).toEqual({ accountId: null, shared: false });
});

it("chooses different accounts in two spaces, overrides owner heuristics, and applies changes to live credentials", async () => {
  const items = connectTwo();
  const work = items.find((a) => a.accountLabel === "sam-work");
  const personal = items.find((a) => a.accountLabel === "sam-personal");
  if (!work || !personal) throw Error("Missing fixture accounts");
  await call("usr_sam", "spc_alpha", "github.selection.set", { accountId: work.id, shared: false });
  await call("usr_sam", "spc_beta", "github.selection.set", { accountId: personal.id, shared: false });
  const app = new Hono<AppEnv>();
  let space = "spc_alpha";
  app.use("*", async (c, next) => {
    c.set("principal", jobToken("usr_sam", space));
    await next();
  });
  app.onError((error, c) => c.json({ message: error.message }, ApiError.from(error).status as 401));
  mountGithubCredential(app, {
    registry,
    accounts,
    savedAccounts: saved,
    selections,
    client: new GithubClient(loadServerConfig()),
    audit,
  });
  const credential = () =>
    app.request("/api/v1/github/credential", {
      method: "POST",
      body: JSON.stringify({ host: "github.com", owner: "sam-personal" }),
    });
  expect(await (await credential()).json()).toEqual({ token: WORK });
  expect(await call("usr_sam", space, "github.status")).toMatchObject({ login: "sam-work" });
  space = "spc_beta";
  expect(await (await credential()).json()).toEqual({ token: PERSONAL });
  await call("usr_sam", space, "github.selection.set", { accountId: work.id, shared: false });
  expect(await (await credential()).json()).toEqual({ token: WORK });
  expect(accounts.current("usr_sam")?.user.login).toBe("sam-personal");
  expect(JSON.stringify(audit.events)).not.toContain(WORK);
  await saved.remove("usr_sam", "github", work.id);
  expect((await credential()).status).toBe(401);
  facts.members.delete("usr_sam/spc_beta");
  expect((await credential()).status).toBe(404);
});

it("allows only administrators to publish their own shared account, and keeps personal choices separate", async () => {
  const [work] = connectTwo();
  if (!work) throw Error("Missing fixture account");
  await expect(
    call("usr_sam", "spc_alpha", "github.selection.set", { accountId: work.id, shared: true }),
  ).rejects.toMatchObject({ code: "forbidden" });
  await expect(
    call("usr_priya", "spc_alpha", "github.selection.set", { accountId: work.id, shared: false }),
  ).rejects.toMatchObject({ code: "not_found" });
  facts.member("usr_sam", "spc_alpha", "admin");
  await call("usr_sam", "spc_alpha", "github.selection.set", { accountId: work.id, shared: true });
  expect(selections.resolve("spc_alpha", "usr_priya")?.value).toBe(WORK);
  expect(selections.get("spc_alpha", "usr_priya")).toEqual({ accountId: null, shared: true });
  expect(selections.resolve("spc_beta", "usr_priya")).toBeUndefined();
  accounts.save({ personId: "usr_priya", token: PERSONAL, user: user(33, "priya-example") });
  const own = saved.list("usr_priya", "github").items[0];
  if (!own) throw Error("Missing personal account");
  await call("usr_priya", "spc_alpha", "github.selection.set", { accountId: own.id, shared: false });
  expect(selections.resolve("spc_alpha", "usr_priya")?.value).toBe(PERSONAL);
});

it("reconnects an inactive account in place without changing its name, the default or space bindings", () => {
  const [work] = connectTwo();
  if (!work) throw Error("Missing fixture account");
  saved.update("usr_sam", "github", work.id, { name: "Work" });
  selections.set("spc_alpha", "usr_sam", work.id, false);
  saved.replace("usr_sam", "github", work.id, {
    bytes: Buffer.from("fictional-rotated-token"),
    accountLabel: "sam-work",
    meta: { ...user(11, "sam-work"), method: "device" },
  });
  expect(selections.resolve("spc_alpha", "usr_sam")?.value).toBe("fictional-rotated-token");
  expect(saved.list("usr_sam", "github").items.find((a) => a.id === work.id)?.name).toBe("Work");
  expect(saved.metadata("usr_sam", "github", work.id).method).toBe("device");
  expect(accounts.current("usr_sam")?.user.login).toBe("sam-personal");
});

it("restores personal defaults when an admin removes the shared bot, while explicit bindings still fail closed", async () => {
  const [work] = connectTwo();
  if (!work) throw Error("Missing fixture account");
  saved.onChange(({ personId, service }) => {
    if (service === "github") selections.changedOwner(personId);
  });
  accounts.save({ personId: "usr_priya", token: PERSONAL, user: user(33, "priya-example") });
  selections.set("spc_alpha", "usr_sam", work.id, true);
  selections.set("spc_beta", "usr_sam", work.id, false);
  expect(selections.resolve("spc_alpha", "usr_priya")?.value).toBe(WORK);
  await saved.remove("usr_sam", "github", work.id);
  expect(selections.resolve("spc_alpha", "usr_priya")).toBeUndefined();
  expect(await call("usr_priya", "spc_alpha", "github.status")).toMatchObject({
    login: "priya-example",
    signedIn: true,
  });
  expect(() => selections.resolve("spc_beta", "usr_sam")).toThrow("removed");
});
