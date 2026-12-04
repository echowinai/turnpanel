import { Resvg } from "@resvg/resvg-wasm";
import { beforeAll, describe, expect, it } from "vitest";
import { loadRenderer, PWA_ICONS, pwaManifest, renderIcon } from "./pwa.js";

/** The installed app's manifest and icons (screens.md section 7, "Installed app"). */

const svgOf = (body: string, viewBox: string) =>
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">${body}</svg>`);
/** A wide red bar with nothing around it: not square, so it has to be fitted. */
const WIDE = svgOf('<rect width="40" height="10" fill="#ff0000"/>', "0 0 40 10");

/** The size and RGBA pixels of a PNG, read back through the same renderer. */
function decode(png: Buffer): { width: number; height: number; at(x: number, y: number): number[] } {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}"><image width="${width}" height="${height}" xlink:href="data:image/png;base64,${png.toString("base64")}"/></svg>`;
  const pixels = new Resvg(svg).render().pixels;
  return {
    width,
    height,
    at: (x, y) => Array.from(pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)),
  };
}

beforeAll(() => loadRenderer());

describe("the installed app's manifest", () => {
  it("is the organization's name and icons when it has them", () => {
    const m = pwaManifest({ name: "Northwind Studio", logoVersion: 42, theme: "light" });
    expect(m.name).toBe("Northwind Studio");
    expect(m.short_name).toBe("Northwind Studio");
    expect(m.icons).toEqual([
      { src: "/api/sign-in/logo/icon-192.png?v=42", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/api/sign-in/logo/icon-512.png?v=42", sizes: "512x512", type: "image/png", purpose: "any" },
      {
        src: "/api/sign-in/logo/icon-maskable-512.png?v=42",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ]);
  });

  it("is TurnPanel's without them, and follows the theme", () => {
    const m = pwaManifest({ name: null, logoVersion: null, theme: "dark" });
    expect(m.name).toBe("TurnPanel");
    expect(m.short_name).toBe("TurnPanel");
    expect((m.icons as { src: string }[]).map((i) => i.src)).toEqual([
      "/icons/icon-192.png",
      "/icons/icon-512.png",
      "/icons/icon-maskable-512.png",
    ]);
    expect(m.theme_color).toBe("#070a14");
    expect(pwaManifest({ name: "  ", logoVersion: null, theme: "light" }).name).toBe("TurnPanel");
    expect(pwaManifest({ name: null, logoVersion: null, theme: "light" }).theme_color).toBe("#e9eef8");
  });
});

describe("drawing the logo as an icon", () => {
  it("draws every size square, fitting a wide logo in the middle and keeping transparency", async () => {
    for (const [name, spec] of Object.entries(PWA_ICONS)) {
      const png = await renderIcon({ type: "image/svg+xml", bytes: WIDE }, spec);
      expect(png, name).not.toBeNull();
      const img = decode(png as Buffer);
      expect([img.width, img.height], name).toEqual([spec.size, spec.size]);
      const mid = Math.floor(spec.size / 2);
      // The logo in the middle, not stretched to the top edge.
      expect(img.at(mid, mid), name).toEqual([255, 0, 0, 255]);
      const top = img.at(mid, 2);
      if (spec.background) expect(top, name).toEqual([255, 255, 255, 255]);
      else expect(top[3], name).toBe(0);
    }
  });

  it("keeps a maskable icon's logo inside the safe zone", async () => {
    const square = svgOf('<rect width="10" height="10" fill="#0000ff"/>', "0 0 10 10");
    const img = decode(
      (await renderIcon(
        { type: "image/svg+xml", bytes: square },
        PWA_ICONS["icon-maskable-512.png"],
      )) as Buffer,
    );
    expect(img.at(256, 256)).toEqual([0, 0, 255, 255]);
    // 30% in from the edge is outside the logo, on white.
    expect(img.at(Math.floor(512 * 0.2), 256)).toEqual([255, 255, 255, 255]);
  });

  it("draws a PNG logo", async () => {
    const png = (await renderIcon(
      { type: "image/svg+xml", bytes: WIDE },
      PWA_ICONS["icon-512.png"],
    )) as Buffer;
    const again = await renderIcon({ type: "image/png", bytes: png }, PWA_ICONS["apple-touch-icon.png"]);
    expect(decode(again as Buffer).at(90, 90)).toEqual([255, 0, 0, 255]);
  });

  it("gives nothing for a picture it can't draw, so the caller shows the default", async () => {
    const fake = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(32, 1),
    ]);
    expect(await renderIcon({ type: "image/png", bytes: fake }, PWA_ICONS["icon-192.png"])).toBeNull();
    expect(
      await renderIcon({ type: "image/webp", bytes: Buffer.from("RIFF....WEBP") }, PWA_ICONS["icon-192.png"]),
    ).toBeNull();
    expect(
      await renderIcon({ type: "image/svg+xml", bytes: svgOf("", "0 0 8 8") }, PWA_ICONS["icon-192.png"]),
    ).toBeNull();
  });
});
