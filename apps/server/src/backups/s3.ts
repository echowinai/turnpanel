import { createHash, createHmac, randomBytes } from "node:crypto";

/**
 * Just enough S3 for the connection check (backups.md section 3): list the bucket, write a test object, delete it.
 * Requests are signed with AWS Signature Version 4 over an unsigned payload, which every S3-compatible store takes
 * (AWS S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO). restic does everything else itself.
 */

export interface S3Location {
  endpoint: string;
  bucket: string;
  region: string;
  pathStyle: boolean;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export type Fetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ status: number; text(): Promise<string> }>;

const hex = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const hmac = (key: Buffer | string, text: string) => createHmac("sha256", key).update(text).digest();

/** RFC 3986 encoding, as SigV4 wants it (slashes kept in paths). */
function enc(text: string, keepSlash = false): string {
  return encodeURIComponent(text)
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(keepSlash ? /%2F/g : /$^/, "/");
}

/** The URL of an object (or the bucket, for an empty key) in path or virtual-hosted style. */
export function objectUrl(loc: S3Location, key: string, query: Record<string, string> = {}): URL {
  const base = new URL(loc.endpoint);
  const path = base.pathname.replace(/\/+$/, "");
  const url = loc.pathStyle
    ? new URL(`${base.protocol}//${base.host}${path}/${loc.bucket}/${enc(key, true)}`)
    : new URL(`${base.protocol}//${loc.bucket}.${base.host}${path}/${enc(key, true)}`);
  const q = Object.keys(query)
    .sort()
    .map((k) => `${enc(k)}=${enc(query[k] as string)}`)
    .join("&");
  url.search = q;
  return url;
}

/** The headers of one signed request. Exported so the signature is tested against AWS's own example. */
export function signRequest(o: {
  method: string;
  url: URL;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string | undefined;
  now: Date;
  payloadHash?: string;
  headers?: Record<string, string>;
}): Record<string, string> {
  const amzDate = o.now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const day = amzDate.slice(0, 8);
  const payload = o.payloadHash ?? "UNSIGNED-PAYLOAD";
  const headers: Record<string, string> = {
    host: o.url.host,
    "x-amz-content-sha256": payload,
    "x-amz-date": amzDate,
    ...(o.sessionToken ? { "x-amz-security-token": o.sessionToken } : {}),
    ...Object.fromEntries(Object.entries(o.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
  };
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${String(headers[n]).trim()}\n`).join("");
  const signedHeaders = names.join(";");
  // URL already holds the query encoded and sorted by objectUrl; keep it as it is.
  const canonicalQuery = o.url.search.replace(/^\?/, "");
  const canonical = [o.method, o.url.pathname, canonicalQuery, canonicalHeaders, signedHeaders, payload].join(
    "\n",
  );
  const scope = `${day}/${o.region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, hex(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${o.secretAccessKey}`, day), o.region), "s3"), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  const out: Record<string, string> = { ...headers };
  delete out.host;
  out.authorization = `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return out;
}

/** One step of the check; `write` covers writing and deleting the test object. */
export interface CheckStep {
  step: "list" | "write";
  ok: boolean;
  message: string;
}

function why(status: number, body: string): string {
  const code = /<Code>([^<]+)<\/Code>/.exec(body)?.[1];
  const message = /<Message>([^<]+)<\/Message>/.exec(body)?.[1];
  if (
    status === 403 ||
    code === "AccessDenied" ||
    code === "SignatureDoesNotMatch" ||
    code === "InvalidAccessKeyId"
  )
    return `The store refused the keys${code ? ` (${code})` : ""}. Check the access key, the secret and what they may do.`;
  if (status === 404 || code === "NoSuchBucket") return "There is no such bucket at that address.";
  if (code === "AuthorizationHeaderMalformed" || code === "InvalidRegion")
    return `The region is wrong for this bucket${message ? ` (${message})` : ""}.`;
  return `The store answered ${status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}.`;
}

/** Lists the bucket at the prefix, writes a small test object and deletes it. Stops at the first step that fails. */
export async function checkBucket(
  loc: S3Location,
  prefix: string,
  o: { fetch?: Fetch; now?: () => Date } = {},
): Promise<CheckStep[]> {
  const doFetch: Fetch = o.fetch ?? ((url, init) => fetch(url, init));
  const now = o.now ?? (() => new Date());
  const steps: CheckStep[] = [];
  const send = async (method: string, url: URL, body?: string) => {
    const headers = signRequest({
      method,
      url,
      region: loc.region,
      accessKeyId: loc.accessKeyId,
      secretAccessKey: loc.secretAccessKey,
      sessionToken: loc.sessionToken,
      now: now(),
      ...(body !== undefined ? { payloadHash: hex(body) } : {}),
    });
    return doFetch(url.toString(), { method, headers, ...(body !== undefined ? { body } : {}) });
  };
  const attempt = async (
    step: CheckStep["step"],
    run: () => Promise<{ status: number; text(): Promise<string> }>,
    okText: string,
  ) => {
    try {
      const res = await run();
      if (res.status >= 200 && res.status < 300) {
        steps.push({ step, ok: true, message: okText });
        return true;
      }
      steps.push({ step, ok: false, message: why(res.status, await res.text().catch(() => "")) });
    } catch (e) {
      steps.push({
        step,
        ok: false,
        message: `TurnPanel couldn't reach ${new URL(loc.endpoint).host}: ${(e as Error).message}`,
      });
    }
    return false;
  };
  const listPrefix = prefix ? `${prefix.replace(/\/+$/, "")}/` : "";
  if (
    !(await attempt(
      "list",
      () => send("GET", objectUrl(loc, "", { "list-type": "2", "max-keys": "1", prefix: listPrefix })),
      "The bucket can be listed.",
    ))
  )
    return steps;
  const key = `${listPrefix}.turnpanel-check-${randomBytes(6).toString("hex")}`;
  if (
    !(await attempt(
      "write",
      () => send("PUT", objectUrl(loc, key), "TurnPanel checks it can write here.\n"),
      "",
    ))
  )
    return steps;
  // One step for writing and deleting: the second answer replaces the first.
  steps.pop();
  if (
    !(await attempt(
      "write",
      () => send("DELETE", objectUrl(loc, key)),
      "A test object was written and deleted.",
    ))
  ) {
    const failed = steps[steps.length - 1] as CheckStep;
    failed.message = `A test object was written, but deleting it failed: ${failed.message}`;
  }
  return steps;
}
