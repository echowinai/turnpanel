import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Resvg } from "@resvg/resvg-wasm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type OwnerServer, startOwnerServer } from "./testing/owner-server.js";
import { loadRenderer } from "./workspace-settings/pwa.js";

/** The installed app's name and icon through a whole server (screens.md section 7, "Installed app"). */

const url = (type: string, bytes: Buffer) => `data:${type};base64,${bytes.toString("base64")}`;
const svg = (fill: string) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10"><rect width="20" height="10" fill="${fill}"/></svg>`,
  );
/** TurnPanel's own apple-touch icon, as the built UI would hold it. */
const DEFAULT_TOUCH_ICON = Buffer.from("default apple-touch icon");

const uiDir = mkdtempSync(join(tmpdir(), "tp-pwa-ui-"));
writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>TurnPanel</title>");
writeFileSync(join(uiDir, "apple-touch-icon.png"), DEFAULT_TOUCH_ICON);

type Manifest = {
  name: string;
  short_name: string;
  theme_color: string;
  icons: { src: string; sizes: string }[];
};

let northwind: OwnerServer;
let harbour: OwnerServer;

beforeAll(async () => {
  // The test reads the icons back with the same renderer the server draws them with, loaded once.
  await loadRenderer();
  [northwind, harbour] = await Promise.all([
    startOwnerServer({ server: { uiDir } }),
    startOwnerServer({ server: { uiDir } }),
  ]);
}, 60_000);

afterAll(async () => {
  await Promise.all([northwind?.server.stop(), harbour?.server.stop()]);
});

const manifest = async (o: OwnerServer, path = "/manifest.webmanifest") => {
  const res = await fetch(`${o.server.url}${path}`);
  expect(res.headers.get("content-type")).toContain("application/manifest+json");
  expect(res.headers.get("cache-control")).toBe("no-cache");
  return (await res.json()) as Manifest;
};

/** The colour in the middle of a PNG the server drew, and its size. */
async function middle(o: OwnerServer, path: string): Promise<{ size: number; rgba: number[] }> {
  const res = await fetch(`${o.server.url}${path}`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/png");
  const png = Buffer.from(await res.arrayBuffer());
  const size = png.readUInt32BE(16);
  const pixels = new Resvg(
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${size}" height="${size}"><image width="${size}" height="${size}" xlink:href="data:image/png;base64,${png.toString("base64")}"/></svg>`,
  ).render().pixels;
  const i = ((size / 2) * size + size / 2) * 4;
  return { size, rgba: Array.from(pixels.subarray(i, i + 4)) };
}

describe("the installed app", () => {
  it("is TurnPanel's name and icons before the organization has either", async () => {
    const m = await manifest(northwind);
    expect(m.name).toBe("TurnPanel");
    expect(m.icons.map((i) => i.src)).toEqual([
      "/icons/icon-192.png",
      "/icons/icon-512.png",
      "/icons/icon-maskable-512.png",
    ]);
    const touch = await fetch(`${northwind.server.url}/apple-touch-icon.png`);
    expect(Buffer.from(await touch.arrayBuffer()).equals(DEFAULT_TOUCH_ICON)).toBe(true);
    const icon = await fetch(`${northwind.server.url}/api/sign-in/logo/icon-512.png`, { redirect: "manual" });
    expect(icon.status).toBe(302);
    expect(icon.headers.get("location")).toBe("/icons/icon-512.png");
  });

  it("takes the organization's name with no logo, and keeps TurnPanel's icons", async () => {
    await northwind.tool("settings.set", { name: "Northwind Studio" });
    const m = await manifest(northwind);
    expect([m.name, m.short_name]).toEqual(["Northwind Studio", "Northwind Studio"]);
    expect(m.icons[0]?.src).toBe("/icons/icon-192.png");
    const dark = await manifest(northwind, "/manifest-dark.webmanifest");
    expect(dark.name).toBe("Northwind Studio");
    expect(dark.theme_color).toBe("#070a14");
  });

  it("takes the organization's logo, drawn at every size, and a new logo is a new address", async () => {
    const saved = await northwind.tool<{ logoUrl: string }>("settings.setLogo", {
      image: url("image/svg+xml", svg("#ff0000")),
    });
    const version = new URL(saved.body.logoUrl, northwind.server.url).searchParams.get("v");
    const m = await manifest(northwind);
    expect(m.icons.map((i) => [i.src, i.sizes])).toEqual([
      [`/api/sign-in/logo/icon-192.png?v=${version}`, "192x192"],
      [`/api/sign-in/logo/icon-512.png?v=${version}`, "512x512"],
      [`/api/sign-in/logo/icon-maskable-512.png?v=${version}`, "512x512"],
    ]);
    for (const icon of m.icons) {
      const drawn = await middle(northwind, icon.src);
      expect(drawn.size).toBe(Number(icon.sizes.split("x")[0]));
      expect(drawn.rgba).toEqual([255, 0, 0, 255]);
    }
    const cached = await fetch(`${northwind.server.url}${m.icons[0]?.src}`);
    expect(cached.headers.get("cache-control")).toContain("immutable");
    expect(cached.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await middle(northwind, "/apple-touch-icon.png")).toEqual({ size: 180, rgba: [255, 0, 0, 255] });
    expect(await middle(northwind, `/api/sign-in/logo/apple-touch-icon.png?v=${version}`)).toEqual({
      size: 180,
      rgba: [255, 0, 0, 255],
    });

    await northwind.tool("settings.setLogo", { image: url("image/svg+xml", svg("#00ff00")) });
    const next = await manifest(northwind);
    expect(next.icons[0]?.src).not.toBe(m.icons[0]?.src);
    expect((await middle(northwind, next.icons[0]?.src as string)).rgba).toEqual([0, 255, 0, 255]);
    expect((await middle(northwind, "/apple-touch-icon.png")).rgba).toEqual([0, 255, 0, 255]);
  });

  it("shows another organization only its own name and logo", async () => {
    await harbour.tool("settings.set", { name: "Harbour Lights" });
    await harbour.tool("settings.setLogo", { image: url("image/svg+xml", svg("#0000ff")) });
    const [a, b] = [await manifest(northwind), await manifest(harbour)];
    expect([a.name, b.name]).toEqual(["Northwind Studio", "Harbour Lights"]);
    expect((await middle(harbour, b.icons[1]?.src as string)).rgba).toEqual([0, 0, 255, 255]);
    expect((await middle(northwind, a.icons[1]?.src as string)).rgba).toEqual([0, 255, 0, 255]);
  });

  it("falls back to TurnPanel's icons for a logo it can't draw, and when the logo is removed", async () => {
    const broken = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(32, 1),
    ]);
    await harbour.tool("settings.setLogo", { image: url("image/png", broken) });
    expect((await manifest(harbour)).icons[0]?.src).toBe("/icons/icon-192.png");
    const touch = await fetch(`${harbour.server.url}/apple-touch-icon.png`);
    expect(Buffer.from(await touch.arrayBuffer()).equals(DEFAULT_TOUCH_ICON)).toBe(true);

    await harbour.tool("settings.setLogo", { image: null });
    const m = await manifest(harbour);
    expect(m.name).toBe("Harbour Lights");
    expect(m.icons[0]?.src).toBe("/icons/icon-192.png");
  });
});
