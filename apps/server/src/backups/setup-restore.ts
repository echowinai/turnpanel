import { createHash, createHmac } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ApiError, type backupRestoreTools } from "@turnpanel/api";
import { z } from "zod";
import { readDataKey } from "../cluster/backup.js";
import { wrapForNode } from "../secrets/workspace-key.js";
import { Database } from "../storage/database.js";
import type { ResticSnapshot } from "./restic.js";
import type { ResticOps } from "./store.js";

/**
 * Restoring everything onto a new machine (backups.md section 7.4): from a repository given by its address, keys and
 * the recovery key (or the repository password), list its organizations and restore points, then restore `org/` and
 * every space into an empty data folder, re-key the node and mark every space paused. Used by first-run setup and by
 * `turnpanel backup restore --target <file.json> --snapshot <id|latest>`.
 */

export const setupTarget = z.object({
  endpoint: z.url(),
  region: z.string().min(1).optional(),
  bucket: z.string().min(1),
  prefix: z.string().optional(),
  pathStyle: z.boolean().optional(),
  accessKeyId: z.string().min(1),
  secretAccessKey: z.string().min(1),
});
export type SetupTarget = z.infer<typeof setupTarget>;

/** The recovery key (24 words) or the repository password; one of them opens the repository. */
export const repositorySecret = z
  .object({ recoveryKey: z.string().min(1).optional(), password: z.string().min(1).optional() })
  .refine((s) => Boolean(s.recoveryKey || s.password), {
    message: "Give the recovery key or the repository password.",
  });
export type RepositorySecret = z.infer<typeof repositorySecret>;

/** The target file `turnpanel backup restore --target` reads: the target with the recovery key or password. */
export const targetFile = setupTarget.extend({
  recoveryKey: z.string().min(1).optional(),
  password: z.string().min(1).optional(),
  organizationId: z.string().min(1).optional(),
});

/** The recovery key's words as restic's password: lower case, one space between words. */
export function resticPassword(secret: RepositorySecret): string {
  if (secret.recoveryKey) return secret.recoveryKey.trim().toLowerCase().split(/\s+/).join(" ");
  return secret.password as string;
}

function cleanPrefix(prefix: string | undefined): string {
  return (prefix ?? "").replace(/^\/+|\/+$/g, "");
}

/** `<prefix>/turnpanel/` in the bucket: where every organization's repository is (backups.md section 1). */
export function repositoriesPrefix(target: SetupTarget): string {
  const p = cleanPrefix(target.prefix);
  return p ? `${p}/turnpanel/` : "turnpanel/";
}

/** `s3:<endpoint>/<bucket>/<prefix>/turnpanel/<organizationId>`. */
export function repositoryUrl(target: SetupTarget, organizationId: string): string {
  const endpoint = target.endpoint.replace(/\/+$/, "");
  return `s3:${endpoint}/${target.bucket}/${repositoriesPrefix(target)}${organizationId}`;
}

/** The repository's environment (backups.md section 2): credentials only here, never on a command line. */
export function repositoryEnv(
  target: SetupTarget,
  organizationId: string,
  passwordFile: string,
): Record<string, string> {
  return {
    RESTIC_REPOSITORY: repositoryUrl(target, organizationId),
    RESTIC_PASSWORD_FILE: passwordFile,
    AWS_ACCESS_KEY_ID: target.accessKeyId,
    AWS_SECRET_ACCESS_KEY: target.secretAccessKey,
    AWS_DEFAULT_REGION: target.region ?? "us-east-1",
  };
}

/** Global options for the target: path-style addressing when it asks for it. */
export function resticOptions(target: SetupTarget): string[] {
  return target.pathStyle ? ["-o", "s3.bucket-lookup=path"] : [];
}

export type SetupResticFactory = (
  env: Record<string, string>,
  options: string[],
  opts?: { userns?: boolean },
) => ResticOps & { snapshots(opts?: { tags?: string[] }): Promise<ResticSnapshot[]> };

// -- listing the bucket ---------------------------------------------------------------------------------------------

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const hmac = (key: Buffer | string, s: string) => createHmac("sha256", key).update(s).digest();
const enc = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** AWS Signature V4 for a GET without a body: the headers that sign it. */
export function signV4Get(o: {
  host: string;
  path: string;
  query: [string, string][];
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  now: Date;
}): { query: string; headers: Record<string, string> } {
  const canonicalQuery = o.query
    .map(([k, v]) => [enc(k), enc(v)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const amzDate = o.now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const payload = sha256("");
  const canonical = [
    "GET",
    o.path,
    canonicalQuery,
    `host:${o.host}`,
    `x-amz-content-sha256:${payload}`,
    `x-amz-date:${amzDate}`,
    "",
    "host;x-amz-content-sha256;x-amz-date",
    payload,
  ].join("\n");
  const scope = `${day}/${o.region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  let key = hmac(`AWS4${o.secretAccessKey}`, day);
  key = hmac(key, o.region);
  key = hmac(key, "s3");
  key = hmac(key, "aws4_request");
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  return {
    query: canonicalQuery,
    headers: {
      "x-amz-content-sha256": payload,
      "x-amz-date": amzDate,
      authorization: `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${signature}`,
    },
  };
}

/** A signed `ListObjectsV2` request with a delimiter, for the folders under a prefix. */
export function signedListRequest(
  target: SetupTarget,
  prefix: string,
  now: Date,
  continuation?: string,
): { url: string; headers: Record<string, string> } {
  const endpoint = new URL(target.endpoint);
  const host = target.pathStyle ? endpoint.host : `${target.bucket}.${endpoint.host}`;
  const path = target.pathStyle ? `/${enc(target.bucket)}` : "/";
  const signed = signV4Get({
    host,
    path,
    query: [
      ["delimiter", "/"],
      ["list-type", "2"],
      ["prefix", prefix],
      ...(continuation ? ([["continuation-token", continuation]] as [string, string][]) : []),
    ],
    region: target.region ?? "us-east-1",
    accessKeyId: target.accessKeyId,
    secretAccessKey: target.secretAccessKey,
    now,
  });
  return { url: `${endpoint.protocol}//${host}${path}?${signed.query}`, headers: signed.headers };
}

const unxml = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

/** The organization ids with a repository in the bucket: the folders under `<prefix>/turnpanel/`. */
export async function listOrganizationIds(
  target: SetupTarget,
  fetcher: (url: string, init: { headers: Record<string, string> }) => Promise<Response>,
  now: () => Date = () => new Date(),
): Promise<string[]> {
  const prefix = repositoriesPrefix(target);
  const ids: string[] = [];
  let continuation: string | undefined;
  for (let page = 0; page < 20; page++) {
    const req = signedListRequest(target, prefix, now(), continuation);
    let res: Response;
    try {
      res = await fetcher(req.url, { headers: req.headers });
    } catch {
      throw new ApiError(
        "unavailable",
        `TurnPanel couldn't reach ${new URL(target.endpoint).host}. Check the address.`,
      );
    }
    const body = await res.text();
    if (res.status === 403 || res.status === 401) {
      throw new ApiError(
        "forbidden",
        "The bucket refused these keys. Check the access key and the secret key.",
      );
    }
    if (res.status === 404)
      throw new ApiError("not_found", `There is no bucket called ${target.bucket} there.`);
    if (!res.ok)
      throw new ApiError(
        "unavailable",
        `The bucket answered ${res.status}. Check the address and the region.`,
      );
    for (const m of body.matchAll(/<CommonPrefixes>\s*<Prefix>([^<]*)<\/Prefix>/g)) {
      const id = unxml(m[1] as string)
        .slice(prefix.length)
        .replace(/\/$/, "");
      if (id) ids.push(id);
    }
    const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(body)?.[1];
    if (!next || !/<IsTruncated>true<\/IsTruncated>/.test(body)) break;
    continuation = unxml(next);
  }
  return ids;
}

// -- restore points -------------------------------------------------------------------------------------------------

export interface Manifest {
  format: number;
  at?: string;
  organization?: { id: string; name: string };
  spaces?: { id: string; name: string; kind?: string; sandbox?: string; bytes?: number }[];
  databases?: { bytes?: number }[];
  /** `partial` when some of what the plan holds couldn't be read. Absent: `ok`. */
  status?: "ok" | "partial" | "failed";
}

/** One restore point as setup lists it (`backupRestoreTools.setupRestorePoint`, the UI's shape too). */
export type RestorePointSummary = backupRestoreTools.SetupRestorePoint;

/** Restore points whose manifest is read for their spaces' names and sizes; older ones list by their tags. */
const MANIFESTS_READ = 60;

export type OrganizationSummary = backupRestoreTools.SetupRestoreCatalogue["organizations"][number];

export interface SetupRestoreDeps {
  restic: SetupResticFactory;
  fetch: (url: string, init: { headers: Record<string, string> }) => Promise<Response>;
  /** Where the repository password is written (0600) while restic runs: `<data>/run/backups/`. */
  runDir: string;
  /** Runs restic in the user namespace for the restore itself, so container spaces' files keep their owners. */
  userns?: boolean;
  clock?: () => Date;
}

async function withPassword<T>(
  deps: SetupRestoreDeps,
  secret: RepositorySecret,
  fn: (file: string) => Promise<T>,
): Promise<T> {
  mkdirSync(deps.runDir, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(deps.runDir, "setup-"));
  const file = join(dir, "password");
  writeFileSync(file, resticPassword(secret), { mode: 0o600 });
  try {
    return await fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function readManifest(restic: ResticOps, snapshotId: string): Promise<Manifest | undefined> {
  try {
    const chunks: Buffer[] = [];
    for await (const c of restic.dump(snapshotId, "/manifest.json")) chunks.push(Buffer.from(c as Buffer));
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Manifest;
  } catch {
    return undefined;
  }
}

const tagged = (s: ResticSnapshot, key: string) =>
  (s.tags ?? []).filter((t) => t.startsWith(`${key}:`)).map((t) => t.slice(key.length + 1));

/** The repository's organizations and their restore points, newest first (the index is rebuilt from restic, section 4). */
export async function listRestorePoints(
  deps: SetupRestoreDeps,
  target: SetupTarget,
  secret: RepositorySecret,
): Promise<OrganizationSummary[]> {
  const ids = await listOrganizationIds(target, deps.fetch, deps.clock);
  if (ids.length === 0) {
    throw new ApiError(
      "not_found",
      "There are no TurnPanel backups in that bucket and prefix. Check the prefix.",
    );
  }
  return withPassword(deps, secret, async (passwordFile) => {
    const out: OrganizationSummary[] = [];
    let refused = 0;
    for (const id of ids) {
      const restic = deps.restic(repositoryEnv(target, id, passwordFile), resticOptions(target));
      let snaps: ResticSnapshot[];
      try {
        snaps = await restic.snapshots({ tags: ["turnpanel"] });
      } catch (e) {
        // Another organization's repository, with another key: not this person's to see.
        if (e instanceof ApiError && e.code === "forbidden") {
          refused += 1;
          continue;
        }
        throw e;
      }
      snaps.sort((a, b) => b.time.localeCompare(a.time));
      const manifests = await Promise.all(
        snaps.map((s, i) => (i < MANIFESTS_READ ? readManifest(restic, s.id) : Promise.resolve(undefined))),
      );
      out.push({
        id,
        name: manifests.find((m) => m?.organization?.name)?.organization?.name ?? id,
        restorePoints: snaps.map((s, i) => {
          const m = manifests[i];
          const bytes =
            (m?.spaces ?? []).reduce((n, sp) => n + (sp.bytes ?? 0), 0) +
            (m?.databases ?? []).reduce((n, d) => n + (d.bytes ?? 0), 0);
          return {
            id: s.id,
            at: s.time,
            bytesTotal: bytes,
            status: m?.status ?? "ok",
            verifiedAt: null,
            ...(s.hostname ? { node: s.hostname } : {}),
            spaces: m?.spaces
              ? m.spaces.map((sp) => ({ id: sp.id, name: sp.name }))
              : tagged(s, "space").map((sp) => ({ id: sp, name: sp })),
          };
        }),
      });
    }
    if (out.length === 0 && refused > 0) {
      throw new ApiError(
        "forbidden",
        "That recovery key or password doesn't open any backup in this bucket.",
      );
    }
    return out;
  });
}

// -- restoring everything -------------------------------------------------------------------------------------------

/** Where the node secret key file the install kept outside its data folder is in a restore point (section 4). */
export const SNAPSHOT_SECRET_KEY = "/org/.node-secret-key";

export interface RestoreEverythingInput {
  target: SetupTarget;
  secret: RepositorySecret;
  /** Absent: the only organization in the bucket the key opens. */
  organizationId?: string;
  /** A restic snapshot id (or its short form), or `latest`. */
  snapshot: string;
  /** An empty folder (or one that doesn't exist yet): the data folder, or setup's staging folder. */
  into: string;
  /** This machine's node secret key, which the organization's data key is wrapped under from now on. */
  nodeSecretKey: Buffer;
  /** Says what it is doing. */
  progress?: (step: string) => void;
}

export interface RestoreEverythingResult {
  organizationId: string;
  snapshotId: string;
  at: string;
  spaces: string[];
}

/** Whether a data folder is empty enough to restore into: nothing in it, or nothing at all. */
export function isEmptyFolder(dir: string): boolean {
  return !existsSync(dir) || readdirSync(dir).length === 0;
}

export const NOT_EMPTY =
  "isn't empty, and a restore never overwrites an organization. Point TURNPANEL_DATA_DIR at an empty folder, or move this one aside.";

export async function restoreEverything(
  deps: SetupRestoreDeps,
  input: RestoreEverythingInput,
): Promise<RestoreEverythingResult> {
  if (!isEmptyFolder(input.into)) throw new ApiError("conflict", `${input.into} ${NOT_EMPTY}`);
  const say = input.progress ?? (() => {});
  let orgId = input.organizationId;
  if (!orgId) {
    const orgs = await listRestorePoints(deps, input.target, input.secret);
    if (orgs.length !== 1) {
      throw new ApiError(
        "invalid_input",
        `That bucket holds backups of ${orgs.length} organizations (${orgs.map((o) => `${o.name}: ${o.id}`).join(", ")}). Say which one.`,
      );
    }
    orgId = (orgs[0] as OrganizationSummary).id;
  }
  const organizationId = orgId;
  return withPassword(deps, input.secret, async (passwordFile) => {
    const env = repositoryEnv(input.target, organizationId, passwordFile);
    const restic = deps.restic(env, resticOptions(input.target), { userns: deps.userns === true });
    say("Finding the restore point");
    const snaps = (
      await deps.restic(env, resticOptions(input.target)).snapshots({ tags: ["turnpanel"] })
    ).sort((a, b) => b.time.localeCompare(a.time));
    const chosen =
      input.snapshot === "latest"
        ? snaps[0]
        : snaps.find(
            (s) =>
              s.id === input.snapshot || s.short_id === input.snapshot || s.id.startsWith(input.snapshot),
          );
    if (!chosen) {
      throw new ApiError(
        "not_found",
        input.snapshot === "latest"
          ? "That repository has no restore points yet."
          : `There is no restore point ${input.snapshot} in that repository.`,
      );
    }
    mkdirSync(input.into, { recursive: true, mode: 0o700 });
    const staging = join(input.into, `.restore-${Date.now()}`);
    try {
      say("Downloading the organization and its spaces");
      await restic.restore(chosen.id, { target: staging, include: ["/org", "/spaces", "/manifest.json"] });
      const manifest = existsSync(join(staging, "manifest.json"))
        ? (JSON.parse(readFileSync(join(staging, "manifest.json"), "utf8")) as Manifest)
        : undefined;
      say("Putting the files in place");
      const org = join(staging, "org");
      if (!existsSync(join(org, "cluster.db"))) {
        throw new ApiError(
          "invalid_input",
          "That restore point has no organization in it, so there is nothing to start from.",
        );
      }
      const oldKeyFile = join(staging, SNAPSHOT_SECRET_KEY);
      const oldKey = existsSync(oldKeyFile)
        ? Buffer.from(readFileSync(oldKeyFile, "utf8").trim(), "base64")
        : undefined;
      if (existsSync(oldKeyFile)) rmSync(oldKeyFile);
      for (const name of readdirSync(org)) renameSync(join(org, name), join(input.into, name));
      const spaces = installSnapshotSpaces(staging, input.into);
      say("Re-keying this machine");
      rekeyNode(input.into, oldKey, input.nodeSecretKey);
      const at = manifest?.at ?? chosen.time;
      markRestored(input.into, { snapshotId: chosen.id, at }, spaces);
      return { organizationId, snapshotId: chosen.id, at, spaces };
    } finally {
      removeOrSetAside(staging, input.into);
    }
  });
}

/**
 * Removes a restore's staging folder. One holding members' subordinate-uid files (restic wrote them in the user
 * namespace) can't be removed by the service account itself: it is moved into `<dataRoot>/run/backups/`, where the
 * backup engine removes what earlier processes left through the sandbox helper at its next start. Never throws.
 */
export function removeOrSetAside(path: string, dataRoot: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
    return;
  } catch {
    // Below.
  }
  try {
    const leftovers = join(dataRoot, "run", "backups");
    mkdirSync(leftovers, { recursive: true, mode: 0o700 });
    renameSync(path, join(leftovers, `leftover-${basename(path).replace(/^\.+/, "")}-${Date.now()}`));
  } catch (e) {
    console.warn(`Couldn't remove ${path}; it is left there: ${(e as Error).message}`);
  }
}

/** The snapshot addresses Computer by space id; the live layout addresses it by its home node. */
export function installSnapshotSpaces(snapshot: string, into: string): string[] {
  const from = join(snapshot, "spaces");
  if (!existsSync(from)) return [];
  const db = Database.openReadOnly(join(into, "cluster.db"), "cluster");
  try {
    const ids = readdirSync(from);
    for (const id of ids) {
      const space = db.get<{ kind: string; home_node_id: string }>(
        "select kind, home_node_id from spaces where id = ?",
        [id],
      );
      if (
        space?.kind === "super" &&
        (!space.home_node_id || /[\\/]/.test(space.home_node_id) || space.home_node_id === "..")
      )
        throw new ApiError("invalid_input", "Computer's node identity in this snapshot is invalid.");
      const parent = join(into, space?.kind === "super" ? "super" : "spaces");
      mkdirSync(parent, { recursive: true });
      renameSync(join(from, id), join(parent, space?.kind === "super" ? space.home_node_id : id));
    }
    return ids;
  } finally {
    db.close();
  }
}

/**
 * The organization's data key, wrapped from now on under this machine's node secret key (secrets.md). The restore
 * point holds the old machine's key file when it kept one; without it, the key must be the one this machine has.
 */
export function rekeyNode(dataDir: string, oldKey: Buffer | undefined, newKey: Buffer): void {
  let dataKey: Buffer;
  try {
    dataKey = readDataKey(dataDir, oldKey ?? newKey);
  } catch {
    throw new ApiError(
      "forbidden",
      oldKey
        ? "The restore point's node key doesn't open the organization's secrets, so they can't be moved to this machine."
        : "The restore point has no node key (the old machine kept it in its keychain), and this machine's key doesn't open the organization's secrets. Set TURNPANEL_SECRET_KEY_FILE to the old machine's key file and restore again.",
    );
  }
  const node = JSON.parse(readFileSync(join(dataDir, "node", "node.json"), "utf8")) as { id: string };
  const w = wrapForNode(dataKey, newKey, node.id);
  const db = new DatabaseSync(join(dataDir, "cluster.db"));
  try {
    db.prepare("insert or replace into node_keys (node_id, wrapped_data_key) values (?, ?)").run(
      node.id,
      Buffer.concat([w.nonce, w.wrapped]),
    );
  } finally {
    db.close();
  }
}

/**
 * The banner (`workspace.settings.restored_from_backup`) and every space's `space_settings.restored_from`, paused,
 * so nothing runs until someone starts it (section 7.4).
 */
export function markRestored(
  dataDir: string,
  from: { snapshotId: string; at: string },
  spaces: string[],
): void {
  const cluster = new DatabaseSync(join(dataDir, "cluster.db"));
  try {
    cluster
      .prepare(
        "update workspace set settings = json_set(coalesce(settings, '{}'), '$.restored_from_backup', json(?))",
      )
      .run(JSON.stringify(from));
  } finally {
    cluster.close();
  }
  for (const id of spaces) {
    const file = join(dataDir, "spaces", id, "space.db");
    if (!existsSync(file)) continue;
    const db = new DatabaseSync(file);
    try {
      db.prepare(
        "insert into space_settings (key, value) values ('restored_from', ?) on conflict (key) do update set value = excluded.value",
      ).run(JSON.stringify({ ...from, by: "setup", how: "everything", paused: true }));
    } finally {
      db.close();
    }
  }
}

// -- setup's staging: restored while the server runs, put in place at the next start --------------------------------

/** Setup restores into `<data>/.restore-staging/`; `READY` in it says the server should take it at its next start. */
export const SETUP_STAGING = ".restore-staging";
const READY = "READY";

export function stagingFolder(dataDir: string): string {
  return join(dataDir, SETUP_STAGING);
}

export function markStagingReady(dataDir: string, result: RestoreEverythingResult): void {
  writeFileSync(join(stagingFolder(dataDir), READY), JSON.stringify(result), { mode: 0o600 });
}

/**
 * At start, before anything opens the data folder: a restore setup finished replaces the fresh organization. What
 * was there is kept in `<data>/.before-restore-<time>/` (it held no owner and no spaces). Answers what was restored.
 */
export function applyStagedRestore(
  dataDir: string,
  now: Date = new Date(),
): RestoreEverythingResult | undefined {
  const staging = stagingFolder(dataDir);
  const ready = join(staging, READY);
  if (!existsSync(ready)) {
    // A setup restore cut short leaves its staging behind; it is started again from the setup page. What can't be
    // removed yet (members' files) is set aside for the backup engine, so the start goes on.
    if (existsSync(staging)) removeOrSetAside(staging, dataDir);
    return undefined;
  }
  const result = JSON.parse(readFileSync(ready, "utf8")) as RestoreEverythingResult;
  rmSync(ready);
  const aside = join(dataDir, `.before-restore-${now.toISOString().replace(/[:.]/g, "-")}`);
  mkdirSync(aside, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dataDir)) {
    if (name === SETUP_STAGING || name.startsWith(".before-restore-")) continue;
    renameSync(join(dataDir, name), join(aside, name));
  }
  for (const name of readdirSync(staging)) renameSync(join(staging, name), join(dataDir, name));
  removeOrSetAside(staging, dataDir);
  return result;
}
