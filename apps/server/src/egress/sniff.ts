/**
 * Reads just enough of a connection's first bytes to know where it is going: the server name in a
 * TLS ClientHello, or the request line and headers of an HTTP request. The transparent redirect in
 * the VM (vm-networking.md §3) loses the original destination, so these are the only source.
 */

export type ClientHello =
  | { status: "need_more" }
  | { status: "not_tls" }
  | { status: "ok"; serverName: string | undefined };

/** Parses the server_name extension of a TLS ClientHello held in one record. */
export function parseClientHello(buf: Buffer): ClientHello {
  if (buf.length < 1) return { status: "need_more" };
  if (buf[0] !== 0x16) return { status: "not_tls" };
  if (buf.length < 5) return { status: "need_more" };
  if (buf[1] !== 0x03) return { status: "not_tls" };
  const recordEnd = 5 + buf.readUInt16BE(3);
  if (buf.length < recordEnd) return { status: "need_more" };
  const bad: ClientHello = { status: "not_tls" };
  let p = 5;
  if (buf[p] !== 0x01) return bad; // handshake type client_hello
  p += 4; // type and 3-byte length
  p += 2 + 32; // version and random
  if (p + 1 > recordEnd) return bad;
  p += 1 + (buf[p] as number); // session id
  if (p + 2 > recordEnd) return bad;
  p += 2 + buf.readUInt16BE(p); // cipher suites
  if (p + 1 > recordEnd) return bad;
  p += 1 + (buf[p] as number); // compression methods
  if (p === recordEnd) return { status: "ok", serverName: undefined }; // no extensions
  if (p + 2 > recordEnd) return bad;
  const extEnd = Math.min(recordEnd, p + 2 + buf.readUInt16BE(p));
  p += 2;
  while (p + 4 <= extEnd) {
    const type = buf.readUInt16BE(p);
    const len = buf.readUInt16BE(p + 2);
    p += 4;
    if (p + len > extEnd) return bad;
    if (type === 0 && len >= 5) {
      // server_name_list: 2-byte list length, then entries of type(1) length(2) name.
      let q = p + 2;
      const listEnd = p + len;
      while (q + 3 <= listEnd) {
        const nameType = buf[q] as number;
        const nameLen = buf.readUInt16BE(q + 1);
        q += 3;
        if (q + nameLen > listEnd) return bad;
        if (nameType === 0) {
          return { status: "ok", serverName: buf.toString("ascii", q, q + nameLen).toLowerCase() };
        }
        q += nameLen;
      }
    }
    p += len;
  }
  return { status: "ok", serverName: undefined };
}

export interface HttpHead {
  method: string;
  target: string;
  version: string;
  headers: [string, string][];
  /** Bytes up to and including the blank line. */
  headBytes: number;
}

export const MAX_HEAD_BYTES = 64 * 1024;

export type HeadResult = { status: "need_more" } | { status: "invalid" } | ({ status: "ok" } & HttpHead);

/** Parses an HTTP/1.x request head. Returns need_more until the blank line has arrived. */
export function parseHttpHead(buf: Buffer): HeadResult {
  const end = buf.indexOf("\r\n\r\n");
  if (end === -1) return buf.length > MAX_HEAD_BYTES ? { status: "invalid" } : { status: "need_more" };
  const lines = buf.toString("latin1", 0, end).split("\r\n");
  const request = /^([A-Z]+) (\S+) (HTTP\/1\.[01])$/.exec(lines[0] ?? "");
  if (!request) return { status: "invalid" };
  const headers: [string, string][] = [];
  for (const line of lines.slice(1)) {
    const i = line.indexOf(":");
    if (i <= 0) return { status: "invalid" };
    headers.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
  }
  return {
    status: "ok",
    method: request[1] as string,
    target: request[2] as string,
    version: request[3] as string,
    headers,
    headBytes: end + 4,
  };
}

/** Splits `host`, `host:port` or `[v6]:port`. */
export function splitHostPort(
  value: string,
  defaultPort: number,
): { host: string; port: number } | undefined {
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(value);
  const plain = /^([^:\s/]+)(?::(\d+))?$/.exec(value);
  const m = v6 ?? plain;
  if (!m) return undefined;
  const port = m[2] ? Number(m[2]) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { host: (m[1] as string).toLowerCase().replace(/\.$/, ""), port };
}

/** The destination of a plain HTTP request: the Host header, or the authority of an absolute-form target. */
export function httpDestination(head: HttpHead): { host: string; port: number } | undefined {
  if (/^https?:\/\//i.test(head.target)) {
    try {
      const u = new URL(head.target);
      return splitHostPort(u.host, u.protocol === "https:" ? 443 : 80);
    } catch {
      return undefined;
    }
  }
  const host = head.headers.find(([k]) => k.toLowerCase() === "host")?.[1];
  return host ? splitHostPort(host, 80) : undefined;
}
