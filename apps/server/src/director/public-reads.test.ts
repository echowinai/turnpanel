import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directorTools, type Job, webTools } from "@turnpanel/api";
import { expect, it } from "vitest";
import { registerAgentTools } from "../agent/tools.js";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { WebFetcher } from "../web/fetch.js";
import { permissionTarget, readGrant } from "./public-reads.js";
import { DirectorStore } from "./store.js";

const space = "spc_alpha",
  person = "usr_avery",
  origin = "https://docs.example.org";
const rule = { spaceId: space, origin };
const active = { jobId: "job_director", publicReads: [rule] };
const root = {
  id: "job_root",
  spaceId: space,
  ownerId: person,
  origin: { kind: "director", directorJobId: active.jobId },
} as Job;
const child = { id: "job_child", spaceId: space, ownerId: person, parentJobId: root.id } as Job;
const find = (_: string, id: string) => [child, root].find((j) => j.id === id);
const input = { url: `${origin}/guides/index.html`, delegated: true as const };
it("recognizes exact structured permission arguments including the one permitted proxy", () => {
  const nested = { name: "web.fetch", input };
  expect(permissionTarget("mcp__turnpanel__web_fetch", input)).toBe(input.url);
  expect(permissionTarget("mcp__turnpanel__tools_call", nested)).toBe(input.url);
  expect(permissionTarget(undefined, { server: "turnpanel", tool: "web_fetch", arguments: input })).toBe(
    input.url,
  );
  expect(
    permissionTarget(undefined, { providerIdentifier: "turnpanel", toolName: "tools_call", args: nested }),
  ).toBe(input.url);
  expect(permissionTarget("bash", { ...input, title: "web.fetch" })).toBeUndefined();
  expect(permissionTarget("mcp__turnpanel__web_fetch", { ...input, method: "POST" })).toBeUndefined();
  expect(permissionTarget("mcp__turnpanel__tools_call", { ...nested, name: "tools.call" })).toBeUndefined();
  expect(permissionTarget("mcp__turnpanel__tools_call", { ...nested, space: "spc_other" })).toBeUndefined();
  expect(permissionTarget("mcp__turnpanel__browser_open", input)).toBeUndefined();
  expect(
    permissionTarget(undefined, { server: "other", tool: "web_fetch", arguments: input }),
  ).toBeUndefined();
});
it.each([
  "http://docs.example.org",
  "https://127.0.0.1",
  "https://*.example.org",
  `${origin}/`,
  `${origin}:443`,
  `${origin}?q=1`,
  "https://user@docs.example.org",
])("refuses invalid origin %s", (value) => {
  expect(directorTools.publicReads.safeParse([{ ...rule, origin: value }]).success).toBe(false);
});
it.each([
  ".evil.org",
  "@evil.org",
  "/login",
  "/login.html",
  "/oauth2/authorize",
  "/remove-account",
  "/auth/callback",
  "/password-reset",
  "/payments",
  "/sign-in",
  "/account/delete",
  "/billing/checkout",
  "/oauth",
  "/callback",
  "/logout",
  "/payMENT",
  "/delete",
  "/%61uth",
  "/x/../foo",
  "?secret=1",
  "#token",
  "/a;b",
  ":1234",
])("refuses ambiguous or sensitive target %s", (suffix) => {
  expect(readGrant(active, person, space, child.id, origin + suffix, find)).toBeUndefined();
});
it.each(["/authors", "/payload", "/guides/remove-duplicates"])("allows ordinary page %s", (path) => {
  expect(readGrant(active, person, space, child.id, origin + path, find)?.jobId).toBe(active.jobId);
});
it("binds every ancestor, person, space and active Director, including after reset", () => {
  expect(readGrant(active, person, space, child.id, input.url, find)?.reason).toContain(origin);
  expect(readGrant(active, "usr_other", space, child.id, input.url, find)).toBeUndefined();
  expect(readGrant(active, person, "spc_beta", child.id, input.url, find)).toBeUndefined();
  expect(readGrant({ ...active, jobId: "reset" }, person, space, child.id, input.url, find)).toBeUndefined();
  expect(
    readGrant(active, person, space, child.id, input.url, () => ({ ...child, parentJobId: child.id })),
  ).toBeUndefined();
  expect(
    readGrant(active, person, space, child.id, input.url, (_, id) =>
      id === child.id ? child : { ...root, ownerId: "usr_other" },
    ),
  ).toBeUndefined();
});
it("checks current rules again at execution, leaving ordinary reads unchanged", () => {
  const broker = new Broker(
    new FakeFacts().person(person, "admin").space(space).member(person, space, "admin"),
  );
  const p = jobToken(person, space, child.id);
  const decide = () => broker.decide(p, webTools.webFetch, space, input);
  expect(decide().allowed).toBe(false);
  let rules = [rule];
  broker.publicRead = (who, where, id, url) =>
    readGrant({ ...active, publicReads: rules }, who, where, id, url, find);
  expect(decide().allowed).toBe(true);
  expect(
    broker.decide(session(person), directorTools.directorSettingsSet, undefined, { publicReads: rules })
      .allowed,
  ).toBe(true);
  expect(broker.decide(p, directorTools.directorSettingsSet, undefined, { publicReads: rules }).allowed).toBe(
    false,
  );
  rules = [];
  expect(decide()).toMatchObject({ allowed: false, reason: "director_public_read" });
  expect(broker.decide(p, webTools.webFetch, space, { url: input.url }).allowed).toBe(true);
});
it("reopens the directory and rechecks the persisted rule for proxy execution and revocation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "director-read-"));
  const open = () => Database.open(join(directory, "cluster.db"), { kind: "cluster" });
  let db = open();
  try {
    const first = new DirectorStore(db);
    first.ensure(person);
    first.update(
      person,
      { enabled: true, jobId: active.jobId, spaceId: "spc_director" },
      { revision: 0, rules: [rule] },
    );
    db.close();
    db = open();
    const reopened = new DirectorStore(db);
    const broker = new Broker(
      new FakeFacts().person(person, "admin").space(space).member(person, space, "admin"),
    );
    broker.publicRead = (who, where, id, url) => readGrant(reopened.get(who), who, where, id, url, find);
    const audit = new MemoryAudit();
    const registry = new ToolRegistry(broker, audit);
    registerAgentTools(registry, {
      spaceName: () => "",
      personName: () => "",
      jobHarness: () => undefined,
      instructions: () => [],
      pinnedMemories: () => [],
    });
    const sent: string[] = [];
    const fetcher = new WebFetcher({
      fetch: async (url) => {
        sent.push(String(url));
        return new Response("Public information", { headers: { "Content-Type": "text/plain" } });
      },
    });
    registry.implement(webTools.webFetch, (req) => fetcher.fetchPage(req));
    const call = () =>
      registry.call({
        principal: jobToken(person, space, child.id),
        space,
        tool: "tools.call",
        input: { name: "web.fetch", input },
      });
    await expect(call()).resolves.toMatchObject({ content: "Public information" });
    reopened.update(person, {}, { revision: 1, rules: [] });
    expect(() => reopened.update(person, {}, { revision: 1, rules: [rule] })).toThrow(/changed/);
    await expect(call()).rejects.toMatchObject({ code: "forbidden" });
    expect(audit.events).toContainEqual(expect.objectContaining({ reason: "director_public_read" }));
    expect(sent).toEqual([input.url]);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
it("never follows a delegated redirect", async () => {
  let redirect: RequestInit["redirect"];
  const fetcher = new WebFetcher({
    fetch: async (_, init) => {
      redirect = init?.redirect;
      throw new Error("redirected");
    },
  });
  await expect(fetcher.fetchPage({ ...input, format: "text" })).rejects.toThrow(/redirected/);
  expect(redirect).toBe("error");
});
