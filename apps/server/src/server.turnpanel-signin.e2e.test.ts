import { createHash, generateKeyPairSync } from "node:crypto";
import { request } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type FakeAddon, fakeAddonSpawn, signInCode } from "./addon/testing/fake-addon.js";
import { addonMessage, signAsset } from "./reaching/signed-download.js";
import { type OwnerServer, startOwnerServer, waitFor } from "./testing/owner-server.js";

/**
 * Sign in with TurnPanel through a whole server (identity.md section 3.1): the account connection links the admin,
 * the three routes sign in and link with a fake add-on standing in for TurnPanel's service, the tools unlink, and
 * the workspace setting turns it off. Nothing here reaches the internet.
 */

vi.setConfig({ testTimeout: 40_000 });

const signer = generateKeyPairSync("ed25519");
const keyId = "test-key";
const publicKey = signer.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
const addonBytes = Buffer.from("pretend this is the add-on binary".repeat(50));
const ADDON_BASE = "https://addon.example.org/manifests";
const addonProcesses = fakeAddonSpawn({ onStart: () => ({ device: "connected" }) });

const fakeFetch: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("http://127.0.0.1")) return fetch(input, init);
  if (url === `${ADDON_BASE}/${process.platform}-${process.arch}.json`)
    return new Response(
      JSON.stringify(
        signAsset(
          {
            name: "turnpanel-addon",
            version: "1.0.0",
            url: "https://example.org/addon.bin",
            sha256: createHash("sha256").update(addonBytes).digest("hex"),
          },
          { keyId, privateKey: signer.privateKey },
          addonMessage,
        ),
      ),
      { headers: { "content-type": "application/json" } },
    );
  if (url === "https://example.org/addon.bin") return new Response(addonBytes);
  return new Response("not found", { status: 404 });
};

let s: OwnerServer;
beforeAll(async () => {
  s = await startOwnerServer({
    server: {
      outside: {
        fetch: fakeFetch,
        addon: {
          manifestUrl: () => ADDON_BASE,
          publicKeys: () => [{ keyId, publicKey }],
          official: () => true,
          spawn: addonProcesses.spawn,
          fetch: fakeFetch,
        },
      },
    },
  });
});
afterAll(async () => {
  await s?.server.stop();
});

const fakeAddon = (): FakeAddon => {
  const found = addonProcesses.started.find((p) => p.args.join(" ").includes(s.dataDir))?.fake;
  if (!found) throw new Error("the fake add-on isn't running");
  return found;
};

const methods = async () =>
  (await (await fetch(`${s.server.url}/api/sign-in/methods`)).json()) as { turnpanel: boolean };

/** Plays one browser: start, then the callback TurnPanel's site would send it to. */
async function browse(query: string, cookie = "", code?: string) {
  const start = await fetch(`${s.server.url}/api/sign-in/turnpanel/start?${query}`, {
    redirect: "manual",
    headers: cookie ? { cookie } : {},
  });
  expect(start.status).toBe(302);
  const pending = (
    start.headers.getSetCookie().find((c) => c.startsWith("tp_turnpanel_signin=")) ?? ""
  ).split(";")[0] as string;
  const requestId = Object.keys(fakeAddon().state.signInRequests).at(-1) as string;
  const back = await fetch(
    `${s.server.url}/api/sign-in/turnpanel/callback?request=${requestId}&code=${code ?? signInCode(requestId)}`,
    { redirect: "manual", headers: { cookie: [cookie, pending].filter(Boolean).join("; ") } },
  );
  return { start, back, requestId };
}

describe("Sign in with TurnPanel", () => {
  it("is not offered until a TurnPanel account is connected", async () => {
    await waitFor(() => addonProcesses.started.some((p) => p.fake), 15_000, "the add-on");
    expect(await methods()).toMatchObject({ turnpanel: false });
    expect((await s.tool<{ turnpanel: boolean }>("people.turnpanelLink")).body).toMatchObject({
      linked: false,
    });
  });

  it("links the admin who connects the account, and offers the sign-in", async () => {
    fakeAddon().state.account.links = {
      account: "https://turnpanel.example/account",
      computer: "https://turnpanel.example/account/computers/cmp_fictional",
    };
    const started = await s.tool<{ attemptId: string }>("account.connect", { action: "start" });
    const done = await s.tool<{ status: string }>("account.connect", {
      action: "poll",
      attemptId: started.body.attemptId,
    });
    expect(done.body.status).toBe("connected");
    expect(await methods()).toMatchObject({ turnpanel: true });
    // The pages on TurnPanel's website for the avatar menu: Sam's account is the one the computer belongs to.
    expect((await s.tool("people.turnpanelLink")).body).toMatchObject({
      linked: true,
      email: "sam@example.org",
      pages: {
        account: "https://turnpanel.example/account",
        computer: "https://turnpanel.example/account/computers/cmp_fictional",
      },
    });
  });

  it("signs the linked person in with a session that works on the API", async () => {
    const { back } = await browse("purpose=signin&next=/jobs");
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).toBe("/jobs");
    const cookie = (back.headers.getSetCookie().find((c) => c.includes("session_token")) ?? "").split(";")[0];
    const me = await fetch(`${s.server.url}/api/v1/tools/people.me`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookie as string },
      body: "{}",
    });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { person: { email: string } }).person.email).toBe("sam@example.org");
  });

  it("never makes a session for a request from the network, only for its own callback", async () => {
    const someone = (await s.tool<{ person: { id: string } }>("people.me")).body.person.id;
    for (const path of ["/api/auth/turnpanel/create-session", "/api/auth/turnpanel/create-session/"]) {
      const res = await fetch(`${s.server.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: s.server.url },
        body: JSON.stringify({ userId: someone }),
      });
      expect(res.status).toBe(404);
      expect(res.headers.getSetCookie().some((c) => c.includes("session_token"))).toBe(false);
    }
  });

  it("refuses a Host header that isn't one of the organization's own", async () => {
    // fetch won't send a Host of its own choosing, so this speaks HTTP directly.
    const status = await new Promise<number>((resolve, reject) => {
      const u = new URL(s.server.url);
      const req = request(
        {
          host: u.hostname,
          port: u.port,
          path: "/api/sign-in/turnpanel/start",
          headers: { host: "other.example.net" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it("links another person from their profile, lets an admin remove it, and keeps people apart", async () => {
    const invite = await s.tool<{ link: string }>("people.invite", {
      email: "priya@example.org",
      role: "member",
    });
    const token = invite.body.link.split("/invite/")[1];
    await s.api("/api/v1/invitations/accept", {
      token,
      name: "Priya Shah",
      password: "violet-lantern-harbour-42",
    });
    const signedIn = await fetch(`${s.server.url}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: s.server.url },
      body: JSON.stringify({ email: "priya@example.org", password: "violet-lantern-harbour-42" }),
    });
    const priya = (signedIn.headers.get("set-cookie") ?? "").split(";")[0] as string;
    const asPriya = (name: string, input: unknown = {}) =>
      fetch(`${s.server.url}/api/v1/tools/${name}`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: priya },
        body: JSON.stringify(input),
      });

    // Her account on TurnPanel is not Sam's: linking it works, and linking Sam's would be refused.
    fakeAddon().state.signInUser = { userId: "tpu_priya_2", email: "priya@example.org", name: "Priya Shah" };
    const linked = await browse("purpose=link", priya);
    expect(linked.back.headers.get("location")).toMatch(/^\/people\/usr_/);
    // Her account page, but not the computer's, which is Sam's account's to manage.
    expect(await (await asPriya("people.turnpanelLink")).json()).toMatchObject({
      linked: true,
      email: "priya@example.org",
      pages: { account: "https://turnpanel.example/account", computer: null },
    });
    // She can't read or remove Sam's, being no admin.
    const sam = (await s.tool<{ person: { id: string } }>("people.me")).body.person.id;
    expect((await asPriya("people.turnpanelLink", { personId: sam })).status).toBe(403);
    expect((await asPriya("people.turnpanelUnlink", { personId: sam })).status).toBe(403);

    // Sam's own account can't be linked to her.
    fakeAddon().state.signInUser = { userId: "tpu_sam_1", email: "sam@example.org", name: "Sam Rivera" };
    await asPriya("people.turnpanelUnlink");
    const refused = await browse("purpose=link", priya);
    expect(refused.back.headers.get("location")).toContain("turnpanel_error=already_linked");

    // An admin removes someone else's link; with none left the tool says so.
    fakeAddon().state.signInUser = { userId: "tpu_priya_2", email: "priya@example.org", name: "Priya Shah" };
    await browse("purpose=link", priya);
    const priyaId = (await (await asPriya("people.me")).json()) as { person: { id: string } };
    expect((await s.tool("people.turnpanelUnlink", { personId: priyaId.person.id })).status).toBe(200);
    expect((await s.tool("people.turnpanelUnlink", { personId: priyaId.person.id })).status).toBe(404);
  });

  it("is audited", async () => {
    const actions = (
      (await s.tool<{ items: { action: string }[] }>("audit.query", {})).body.items as { action: string }[]
    ).map((e) => e.action);
    for (const a of [
      "turnpanel_signin.started",
      "session.sign_in",
      "turnpanel_account.linked",
      "turnpanel_account.unlinked",
    ])
      expect(actions, a).toContain(a);
  });

  it("is turned off by the organization setting, which only admins change", async () => {
    expect((await s.tool<{ signInWithTurnpanel: boolean }>("settings.get")).body.signInWithTurnpanel).toBe(
      true,
    );
    await s.tool("settings.set", { signInWithTurnpanel: false });
    expect(await methods()).toMatchObject({ turnpanel: false });
    const res = await fetch(`${s.server.url}/api/sign-in/turnpanel/start`, { redirect: "manual" });
    expect(res.status).toBe(503);
    await s.tool("settings.set", { signInWithTurnpanel: true });
    expect(await methods()).toMatchObject({ turnpanel: true });
  });

  it("turns off in air-gapped mode", async () => {
    await s.tool("settings.airGap", { enabled: true });
    expect(await methods()).toMatchObject({ turnpanel: false });
  });
});
