import { directorTools, type Job, webTools } from "@turnpanel/api";
import { expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { FakeFacts, jobToken, session } from "../testing/fakes.js";
import { WebFetcher } from "../web/fetch.js";
import { permissionTarget, readGrant } from "./public-reads.js";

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
