import { ApiError, type AuditRecordInput, type Principal, settingsTools } from "@turnpanel/api";
import type { Hono } from "hono";
import { svgTextProblem } from "../apps/icon.js";
import type { AppEnv } from "../http/app.js";
import type { Database } from "../storage/database.js";

/** The organization's logo (screens.md section 7): one picture in `workspace_logo`, a version that goes up with every change. */

export const LOGO_PATH = "/api/sign-in/logo";

type Kind = "image/png" | "image/jpeg" | "image/webp" | "image/svg+xml";

interface LogoRow {
  content_type: string | null;
  data: Buffer | null;
  version: number;
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The type the bytes really are, by their first bytes; SVG is text and is checked by the shared SVG rules. */
function sniff(bytes: Buffer): Kind | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG)) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  )
    return "image/webp";
  const head = bytes.subarray(0, 4096).toString("utf8");
  return /<svg[\s>]/i.test(head) ? "image/svg+xml" : null;
}

/** The bytes and type of a logo data URL, or an `invalid_input` error that says what to change. */
export function readLogoDataUrl(dataUrl: string): { bytes: Buffer; type: Kind } {
  const match = /^data:(image\/[a-z+]+);base64,(.*)$/s.exec(dataUrl);
  if (!match) throw new ApiError("invalid_input", "The logo should be a PNG, JPEG, WebP or SVG image.");
  const bytes = Buffer.from(match[2] ?? "", "base64");
  if (bytes.length === 0) throw new ApiError("invalid_input", "That logo file is empty.");
  if (bytes.length > settingsTools.LOGO_MAX_BYTES)
    throw new ApiError(
      "invalid_input",
      `That logo is ${Math.ceil(bytes.length / 1024)} KiB; the limit is ${settingsTools.LOGO_MAX_BYTES / 1024} KiB.`,
    );
  const type = sniff(bytes);
  if (!type || type !== match[1])
    throw new ApiError("invalid_input", "That file isn't a PNG, JPEG, WebP or SVG image.");
  if (type === "image/svg+xml") {
    const problem = svgTextProblem(bytes.toString("utf8"));
    if (problem?.kind === "not_svg")
      throw new ApiError("invalid_input", "That SVG isn't an SVG document (it should start with <svg).");
    if (problem)
      throw new ApiError("invalid_input", `That SVG contains ${problem.what}. A logo is a picture only.`);
  }
  return { bytes, type };
}

const row = (db: Database): LogoRow | undefined =>
  db.get<LogoRow>("select content_type, data, version from workspace_logo where id = 1");

/** `/api/sign-in/logo?v=<version>` while the organization has a logo, else null. */
export function logoUrl(db: Database): string | null {
  const r = row(db);
  return r?.data ? `${LOGO_PATH}?v=${r.version}` : null;
}

/** Stores the logo (null removes it) and returns its new address. The version always goes up, even across a removal. */
export function storeLogo(
  db: Database,
  audit: { record(input: AuditRecordInput): unknown },
  principal: Principal,
  image: string | null,
): string | null {
  const next = image === null ? null : readLogoDataUrl(image);
  const before = row(db);
  if (!next && !before?.data) return null;
  const version = Math.max((before?.version ?? 0) + 1, Date.now());
  db.run(
    `insert into workspace_logo (id, content_type, data, version, updated_at) values (1, ?, ?, ?, ?)
     on conflict (id) do update set content_type = excluded.content_type, data = excluded.data,
       version = excluded.version, updated_at = excluded.updated_at`,
    [next?.type ?? null, next?.bytes ?? null, version, new Date().toISOString()],
  );
  audit.record({
    actor: { type: "person", id: principal.personId ?? "unknown", via: "session" },
    action: "workspace.setting_changed",
    outcome: "success",
    target: { type: "setting", name: "logo" },
    details: { key: "logo", change: next ? (before?.data ? "replaced" : "added") : "removed", source: "ui" },
  });
  return logoUrl(db);
}

/** The headers of a logo: an image only, never script, and cached for as long as its version stands. */
export function logoHeaders(type: string, cacheable: boolean): Record<string, string> {
  return {
    "content-type": type === "image/svg+xml" ? "image/svg+xml; charset=utf-8" : type,
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    "cache-control": cacheable ? "public, max-age=31536000, immutable" : "no-cache",
  };
}

/**
 * `GET /api/sign-in/logo`: the sign-in and invitation pages show it before anyone is signed in, like the
 * organization's name (on Personal, the instance's). Nothing from inside a space.
 */
export function mountLogoRoute(app: Hono<AppEnv>, d: { db: Database }): void {
  app.get(LOGO_PATH, (c) => {
    const r = row(d.db);
    if (c.get("origin").origin === "internal" || !r?.data || !r.content_type)
      throw new ApiError("not_found", "This organization has no logo.");
    const cacheable = c.req.query("v") === String(r.version);
    return new Response(new Uint8Array(r.data), {
      status: 200,
      headers: logoHeaders(r.content_type, cacheable),
    });
  });
}
