import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";

/**
 * The read side of restic's REST backend protocol v2 over a local repository folder (migration.md section 4.1): the
 * target's restic reads the source's move repository through it, and can't change anything. `GET|HEAD /config`,
 * `GET /<type>/` (a listing), `GET|HEAD /<type>/<name>` with `Range`. Everything else is 405. `path` is what follows
 * the route's prefix (`/api/v1/move/restic`).
 */

const TYPES = new Set(["data", "keys", "locks", "snapshots", "index"]);
const NAME = /^[0-9a-f]{64}$/;
const V2 = "application/vnd.x.restic.rest.v2";

function fileOf(repo: string, type: string, name: string): string {
  return type === "data" ? join(repo, "data", name.slice(0, 2), name) : join(repo, type, name);
}

function listing(repo: string, type: string): { name: string; size: number }[] {
  const out: { name: string; size: number }[] = [];
  const dir = join(repo, type);
  if (!existsSync(dir)) return out;
  const add = (folder: string) => {
    for (const e of readdirSync(folder, { withFileTypes: true })) {
      if (e.isDirectory() && type === "data") add(join(folder, e.name));
      else if (e.isFile() && NAME.test(e.name))
        out.push({ name: e.name, size: statSync(join(folder, e.name)).size });
    }
  };
  add(dir);
  return out;
}

function parseRange(header: string | null, size: number): { start: number; end: number } | undefined | "bad" {
  if (!header) return undefined;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return "bad";
  let start: number;
  let end: number;
  if (m[1] === "") {
    const n = Number(m[2]);
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start > end || start >= size) return "bad";
  return { start, end };
}

const body = (s: Readable) => Readable.toWeb(s) as unknown as ReadableStream;

export function restBackendResponse(
  repo: string,
  method: string,
  path: string,
  headers: { range?: string | null; accept?: string | null },
): Response {
  const m = method.toUpperCase();
  if (m !== "GET" && m !== "HEAD") return new Response(null, { status: 405 });
  const parts = path.replace(/^\/+/, "").split("/");
  if (parts.length === 1 && parts[0] === "config") {
    const file = join(repo, "config");
    if (!existsSync(file)) return new Response(null, { status: 404 });
    const size = statSync(file).size;
    return new Response(m === "HEAD" ? null : body(createReadStream(file)), {
      headers: { "Content-Length": String(size), "Content-Type": "application/octet-stream" },
    });
  }
  const type = parts[0] ?? "";
  if (!TYPES.has(type)) return new Response(null, { status: 404 });
  if (parts.length === 2 && parts[1] === "") {
    if (m === "HEAD") return new Response(null, { status: 200 });
    const items = listing(repo, type);
    const v2 = (headers.accept ?? "").includes(V2);
    return new Response(JSON.stringify(v2 ? items : items.map((i) => i.name)), {
      headers: { "Content-Type": v2 ? V2 : "application/vnd.x.restic.rest.v1" },
    });
  }
  const name = parts[1] ?? "";
  if (parts.length !== 2 || !NAME.test(name)) return new Response(null, { status: 404 });
  const file = fileOf(repo, type, name);
  if (!existsSync(file)) return new Response(null, { status: 404 });
  const size = statSync(file).size;
  const range = parseRange(headers.range ?? null, size);
  if (range === "bad")
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  if (!range) {
    return new Response(m === "HEAD" ? null : body(createReadStream(file)), {
      headers: { "Content-Length": String(size), "Content-Type": "application/octet-stream" },
    });
  }
  const length = range.end - range.start + 1;
  return new Response(
    m === "HEAD" ? null : body(createReadStream(file, { start: range.start, end: range.end })),
    {
      status: 206,
      headers: {
        "Content-Length": String(length),
        "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
        "Content-Type": "application/octet-stream",
      },
    },
  );
}
