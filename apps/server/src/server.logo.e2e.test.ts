import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type OwnerServer, startOwnerServer } from "./testing/owner-server.js";

/** The organization's logo through a whole server (screens.md section 7): admins set it, everyone sees it. */

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (extra = 32) => Buffer.concat([PNG_HEAD, Buffer.alloc(extra, 1)]);
const url = (type: string, bytes: Buffer) => `data:${type};base64,${bytes.toString("base64")}`;
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg>';

let owner: OwnerServer;
let memberCookie = "";

beforeAll(async () => {
  owner = await startOwnerServer();
  await owner.tool("settings.set", { name: "Northwind Studio" });
  const invite = await owner.tool<{ link: string }>("people.invite", {
    email: "priya@example.org",
    role: "member",
  });
  const token = invite.body.link.split("/invite/")[1] as string;
  const accepted = await fetch(`${owner.server.url}/api/v1/invitations/accept`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: owner.server.url },
    body: JSON.stringify({ token, name: "Priya Shah", password: "marble-harbour-47-sunrise" }),
  });
  memberCookie = (accepted.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}, 60_000);

afterAll(async () => {
  await owner?.server.stop();
});

const methods = async () =>
  (await (await fetch(`${owner.server.url}/api/sign-in/methods`)).json()) as { logoUrl: string | null };

describe("organization logo", () => {
  it("has none to begin with, anywhere", async () => {
    expect((await owner.tool<{ logoUrl: string | null }>("settings.get")).body.logoUrl).toBeNull();
    expect((await methods()).logoUrl).toBeNull();
    expect((await fetch(`${owner.server.url}/api/sign-in/logo`)).status).toBe(404);
  });

  it("refuses everyone but an organization admin", async () => {
    const res = await fetch(`${owner.server.url}/api/v1/tools/settings.setLogo`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: owner.server.url, cookie: memberCookie },
      body: JSON.stringify({ image: url("image/png", png()) }),
    });
    expect(res.status).toBe(403);
    expect((await methods()).logoUrl).toBeNull();
  });

  it("refuses a wrong type, a lying type, an oversize file and an unsafe SVG, in words", async () => {
    const bad = async (image: string) =>
      owner.tool<{ error?: { code: string; message: string } }>("settings.setLogo", { image });
    // Not an image at all, said to be a PNG.
    const lying = await bad(url("image/png", Buffer.from("just some text")));
    expect(lying.status).toBe(400);
    expect(JSON.stringify(lying.body)).toContain("isn't a PNG, JPEG, WebP or SVG");
    // A PNG said to be a JPEG.
    expect((await bad(url("image/jpeg", png()))).status).toBe(400);
    // A GIF is not offered.
    expect((await bad(url("image/gif", Buffer.from("GIF89a....")))).status).toBe(400);
    // Over 512 KiB.
    const big = await bad(url("image/png", png(520 * 1024)));
    expect(big.status).toBe(400);
    // Scripts in an SVG.
    const script = await bad(
      url("image/svg+xml", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>x()</script></svg>')),
    );
    expect(script.status).toBe(400);
    expect(JSON.stringify(script.body)).toContain("<script>");
    const handler = await bad(
      url("image/svg+xml", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="x()"></svg>')),
    );
    expect(handler.status).toBe(400);
    expect((await methods()).logoUrl).toBeNull();
  });

  it("stores a PNG, shows its address to everyone and serves it as an image only", async () => {
    const saved = await owner.tool<{ logoUrl: string }>("settings.setLogo", {
      image: url("image/png", png()),
    });
    expect(saved.status).toBe(200);
    expect(saved.body.logoUrl).toMatch(/^\/api\/sign-in\/logo\?v=\d+$/);
    expect((await owner.tool<{ logoUrl: string }>("settings.get")).body.logoUrl).toBe(saved.body.logoUrl);
    expect((await methods()).logoUrl).toBe(saved.body.logoUrl);

    const res = await fetch(`${owner.server.url}${saved.body.logoUrl}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res.headers.get("cache-control")).toContain("immutable");
    expect(Buffer.from(await res.arrayBuffer()).equals(png())).toBe(true);
    // Without the current version it is not cached for a year.
    const bare = await fetch(`${owner.server.url}/api/sign-in/logo`);
    expect(bare.headers.get("cache-control")).toBe("no-cache");

    const preview = await owner.tool<{ link: string }>("people.invite", {
      email: "amara@example.org",
      role: "member",
    });
    const token = preview.body.link.split("/invite/")[1] as string;
    const page = await fetch(`${owner.server.url}/api/v1/invitations/preview?token=${token}`);
    expect(((await page.json()) as { logoUrl: string }).logoUrl).toBe(saved.body.logoUrl);
  });

  it("replaces it with an SVG, bumps the version and serves the SVG sandboxed", async () => {
    const before = (await methods()).logoUrl as string;
    const saved = await owner.tool<{ logoUrl: string }>("settings.setLogo", {
      image: url("image/svg+xml", Buffer.from(SVG)),
    });
    expect(saved.status).toBe(200);
    expect(saved.body.logoUrl).not.toBe(before);
    const res = await fetch(`${owner.server.url}${saved.body.logoUrl}`);
    expect(res.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(await res.text()).toBe(SVG);
  });

  it("removes it, then a new logo has a new version", async () => {
    const before = (await methods()).logoUrl as string;
    const gone = await owner.tool<{ logoUrl: string | null }>("settings.setLogo", { image: null });
    expect(gone.body.logoUrl).toBeNull();
    expect((await methods()).logoUrl).toBeNull();
    expect((await fetch(`${owner.server.url}${before}`)).status).toBe(404);
    const again = await owner.tool<{ logoUrl: string }>("settings.setLogo", {
      image: url("image/png", png(8)),
    });
    expect(again.body.logoUrl).not.toBe(before);
  });

  it("audits each change without the picture", async () => {
    const events = await owner.tool<{ items: { details?: Record<string, unknown> }[] }>("audit.query", {
      action: "workspace.setting_changed",
    });
    const changes = events.body.items.filter((e) => e.details?.key === "logo").map((e) => e.details?.change);
    expect(changes.sort()).toEqual(["added", "added", "removed", "replaced"]);
    expect(JSON.stringify(events.body)).not.toContain("base64");
  });
});
