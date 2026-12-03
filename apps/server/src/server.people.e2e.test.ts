import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig } from "@turnpanel/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "./server.js";
import { FakeHarness } from "./testing/fake-harness.js";
import { ownProxyPort } from "./testing/proxy-env.js";

let server: RunningServer;
let cookie = "";
const owner = { name: "Sam Rivera", email: "sam@example.org", password: "lantern-orchard-91-kettle" };
const PHOTO = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBD";

async function api(path: string, body?: unknown) {
  const res = await fetch(`${server.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.url, cookie },
    body: JSON.stringify(body ?? {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const tool = (name: string, body?: unknown) => api(`/api/v1/tools/${name}`, body);

beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "tp-people-"));
  server = await startServer({
    config: loadServerConfig({
      env: { TURNPANEL_DATA_DIR: dataDir, ...ownProxyPort },
      platform: "darwin",
      home: dataDir,
    }),
    secretKey: randomBytes(32),
    listen: "127.0.0.1:0",
    adapters: () => new Map([["pi", new FakeHarness("pi")]]),
    log: () => {},
  });
  await api("/api/v1/setup", { ...owner, organization: "Northwind Studio" });
  const res = await fetch(`${server.url}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.url },
    body: JSON.stringify({ email: owner.email, password: owner.password }),
  });
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}, 60_000);

afterAll(async () => {
  await server?.stop();
});

describe("pending invitations", () => {
  it("lists, resends with a fresh link, and revokes", async () => {
    const sent = await tool("people.invite", { email: "priya@example.org", role: "member" });
    expect(sent.status).toBe(200);
    const listed = await tool("people.invites");
    expect(listed.body.items).toHaveLength(1);
    expect(listed.body.items[0]).toMatchObject({
      email: "priya@example.org",
      role: "member",
      invitedBy: "Sam Rivera",
      expired: false,
    });

    const again = await tool("people.resendInvite", { inviteId: sent.body.inviteId });
    expect(again.status).toBe(200);
    expect(again.body.link).toMatch(/\/invite\//);
    expect(again.body.link).not.toBe(sent.body.link);

    const revoked = await tool("people.revokeInvite", { inviteId: sent.body.inviteId });
    expect(revoked.body).toEqual({ ok: true });
    expect((await tool("people.invites")).body.items).toEqual([]);
    expect((await tool("people.resendInvite", { inviteId: sent.body.inviteId })).status).toBe(404);
  });
});

describe("the organization's name", () => {
  const preview = async (token: string) => {
    const res = await fetch(`${server.url}/api/v1/invitations/preview?token=${encodeURIComponent(token)}`);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it("is set at setup, shown on an invitation's page to the link's holder, and renamed in Settings", async () => {
    expect((await tool("settings.get")).body.name).toBe("Northwind Studio");
    const sent = await tool("people.invite", { email: "lee@example.org", role: "member" });
    const token = String(sent.body.link).split("/invite/")[1] ?? "";
    expect(await preview(token)).toEqual({
      status: 200,
      body: {
        organization: "Northwind Studio",
        logoUrl: null,
        email: "lee@example.org",
        invitedBy: "Sam Rivera",
        spaces: [],
      },
    });

    const renamed = await tool("settings.set", { name: "  Northwind Labs " });
    expect(renamed.body.name).toBe("Northwind Labs");
    expect((await preview(token)).body.organization).toBe("Northwind Labs");
    const audit = await tool("audit.query", { action: "workspace.setting_changed" });
    expect(audit.body.items.some((i: { details?: { key?: string } }) => i.details?.key === "name")).toBe(
      true,
    );
    await tool("people.revokeInvite", { inviteId: sent.body.inviteId });
    expect((await preview(token)).status).toBe(404);
  });

  it("is on the sign-in page, which anyone may read", async () => {
    const res = await fetch(`${server.url}/api/sign-in/methods`);
    expect(((await res.json()) as { organization: string | null }).organization).toBe("Northwind Labs");
  });

  it("tells an unknown link apart, and refuses an empty name", async () => {
    expect((await preview("not-a-token")).status).toBe(404);
    expect((await tool("settings.set", { name: "   " })).status).toBe(400);
  });
});

describe("profiles", () => {
  it("changes your own name and photo, and shows them on your profile", async () => {
    const changed = await tool("people.updateProfile", { name: "Sam R. Rivera", image: PHOTO });
    expect(changed.body).toMatchObject({ name: "Sam R. Rivera", image: PHOTO });
    const me = (await tool("people.me")).body.person;
    expect(me.image).toBe(PHOTO);
    const profile = await tool("people.get", { personId: me.id });
    expect(profile.body).toMatchObject({ id: me.id, email: owner.email, role: "owner" });
    expect(profile.body.spaces.map((s: { id: string }) => s.id)).toContain(server.superSpaceId);
    expect(profile.body.lastSignInAt).toEqual(expect.any(String));

    const cleared = await tool("people.updateProfile", { image: null });
    expect(cleared.body.image).toBeNull();
  });

  it("refuses an empty change, a remote photo and a missing person", async () => {
    expect((await tool("people.updateProfile", {})).status).toBe(400);
    expect((await tool("people.updateProfile", { image: "https://example.org/a.png" })).status).toBe(400);
    expect((await tool("people.get", { personId: "usr_nobody" })).status).toBe(404);
  });
});

describe("people.inSpace", () => {
  it("gives a space's names and photos without emails or roles", async () => {
    const res = await api(`/api/v1/spaces/${server.superSpaceId}/tools/people.inSpace`, {});
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([expect.objectContaining({ name: "Sam R. Rivera" })]);
    expect(Object.keys(res.body.items[0]).sort()).toEqual(["id", "image", "name"]);
  });
});

describe("people.myProfile", () => {
  const myProfile = () => api(`/api/v1/spaces/${server.superSpaceId}/tools/people.myProfile`, {});

  it("gives your own name and photo, and a null image when you have none", async () => {
    await tool("people.updateProfile", { image: null });
    const none = await myProfile();
    expect(none.status).toBe(200);
    expect(none.body).toEqual({ id: expect.any(String), name: "Sam R. Rivera", image: null });

    await tool("people.updateProfile", { image: PHOTO });
    const me = (await tool("people.me")).body.person;
    expect((await myProfile()).body).toEqual({ id: me.id, name: "Sam R. Rivera", image: PHOTO });
    await tool("people.updateProfile", { image: null });
  });
});
