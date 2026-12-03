import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { readDataKey } from "../cluster/backup.js";
import { createApp } from "../http/app.js";
import { generateDataKey, wrapForNode } from "../secrets/workspace-key.js";
import { Database } from "../storage/database.js";
import { mountSetupRestore } from "./routes.js";
import {
  applyStagedRestore,
  listOrganizationIds,
  listRestorePoints,
  markStagingReady,
  type RestoreEverythingResult,
  repositoryUrl,
  resticPassword,
  restoreEverything,
  type SetupRestoreDeps,
  type SetupTarget,
  SNAPSHOT_SECRET_KEY,
  signV4Get,
  stagingFolder,
} from "./setup-restore.js";
import { setupResticFactory } from "./store-impl.js";
import { fakeFrom } from "./test-kit.js";

const ORG = "wsp_northwind";
const NODE = "node_old";
const SPACE = "spc_alpha";
const WORDS =
  "amber birch cedar delta ember fjord grove harbor iris juniper kettle lantern maple north orchid pebble quartz river spruce tundra umber violet willow yarrow";

const target: SetupTarget = {
  endpoint: "https://s3.example.test",
  region: "auto",
  bucket: "fictional-backups",
  prefix: "/team/",
  pathStyle: true,
  accessKeyId: "AKIAFICTIONAL",
  secretAccessKey: "fictional-secret-key",
};

/** A small organization as a restore point holds it: org/ (cluster.db, node.json, the old key file) and one space. */
function organization() {
  const src = mkdtempSync(join(tmpdir(), "tp-org-"));
  const oldKey = randomBytes(32);
  const dataKey = generateDataKey();
  const cluster = Database.open(join(src, "cluster.db"), { kind: "cluster" });
  cluster.run(
    "insert into nodes (id, name, public_key, cert_fingerprint, platform, arch, joined_at) values (?, ?, ?, ?, ?, ?, ?)",
    [
      NODE,
      "old-laptop",
      "fictional-public-key",
      "fictional-fingerprint",
      "linux",
      "arm64",
      "2026-10-01T00:00:00Z",
    ],
  );
  cluster.run("insert into workspace (id, name, created_at) values (?, ?, ?)", [
    ORG,
    "Northwind Studio",
    "2026-10-01T00:00:00Z",
  ]);
  const w = wrapForNode(dataKey, oldKey, NODE);
  cluster.run("insert into node_keys (node_id, wrapped_data_key) values (?, ?)", [
    NODE,
    Buffer.concat([w.nonce, w.wrapped]),
  ]);
  cluster.exec("pragma wal_checkpoint(truncate)");
  cluster.close();
  // The space's database as far as a restore touches it (opening a real one needs sqlite-vec, which musl lacks).
  const space = new DatabaseSync(join(src, "space.db"));
  space.exec("create table space_settings (key text not null primary key, value text not null)");
  space.close();
  const b64 = (f: string) => `base64:${readFileSync(join(src, f)).toString("base64")}`;
  const tree: Record<string, string | null> = {
    "/manifest.json": JSON.stringify({
      format: 1,
      at: "2026-11-10T02:30:00.000Z",
      organization: { id: ORG, name: "Northwind Studio" },
    }),
    "/org/cluster.db": b64("cluster.db"),
    "/org/node/node.json": JSON.stringify({ id: NODE }),
    "/org/secrets": null,
    [SNAPSHOT_SECRET_KEY]: oldKey.toString("base64"),
    [`/spaces/${SPACE}/space.db`]: b64("space.db"),
    [`/spaces/${SPACE}/folder/notes.md`]: "notes",
  };
  const fake = fakeFrom({
    password: WORDS,
    snapshots: [
      {
        id: "aaaa1111",
        hostname: NODE,
        time: "2026-11-09T02:30:00Z",
        tags: ["turnpanel", `org:${ORG}`, `space:${SPACE}`],
      },
      {
        id: "bbbb2222",
        hostname: NODE,
        time: "2026-11-10T02:30:00Z",
        tags: ["turnpanel", `org:${ORG}`, `space:${SPACE}`],
      },
    ],
    trees: { aaaa1111: tree, bbbb2222: tree },
  });
  const listing = `<?xml version="1.0"?><ListBucketResult><Prefix>team/turnpanel/</Prefix><CommonPrefixes><Prefix>team/turnpanel/${ORG}/</Prefix></CommonPrefixes><IsTruncated>false</IsTruncated></ListBucketResult>`;
  const requests: string[] = [];
  const runDir = mkdtempSync(join(tmpdir(), "tp-run-"));
  const deps: SetupRestoreDeps = {
    restic: setupResticFactory({ runner: fake, baseEnv: {}, runDir, cacheDir: join(runDir, "cache") }),
    fetch: async (url) => {
      requests.push(url);
      return new Response(listing, { status: 200 });
    },
    runDir,
  };
  return { deps, fake, dataKey, requests };
}

describe("the repository (backups.md section 7.4)", () => {
  it("signs a bucket listing with AWS Signature V4", () => {
    // The example of AWS's own documentation for a GET Bucket request.
    const signed = signV4Get({
      host: "examplebucket.s3.amazonaws.com",
      path: "/",
      query: [
        ["max-keys", "2"],
        ["prefix", "J"],
      ],
      region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      now: new Date("2013-05-24T00:00:00Z"),
    });
    expect(signed.headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
    );
  });

  it("finds each organization's repository under <prefix>/turnpanel/", async () => {
    const { deps, requests } = organization();
    await expect(listOrganizationIds(target, deps.fetch)).resolves.toEqual([ORG]);
    expect(requests[0]).toBe(
      "https://s3.example.test/fictional-backups?delimiter=%2F&list-type=2&prefix=team%2Fturnpanel%2F",
    );
    expect(repositoryUrl(target, ORG)).toBe(
      `s3:https://s3.example.test/fictional-backups/team/turnpanel/${ORG}`,
    );
  });

  it("says when the bucket refuses the keys", async () => {
    await expect(
      listOrganizationIds(
        target,
        async () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("lists the organizations and restore points newest first, opened with the recovery key", async () => {
    const { deps, fake } = organization();
    const loose = WORDS.toUpperCase().split(" ").join("  \n ");
    expect(resticPassword({ recoveryKey: loose })).toBe(WORDS);
    const orgs = await listRestorePoints(deps, target, { recoveryKey: loose });
    expect(orgs).toEqual([
      {
        id: ORG,
        name: "Northwind Studio",
        restorePoints: [
          {
            id: "bbbb2222",
            at: "2026-11-10T02:30:00Z",
            bytesTotal: 0,
            node: NODE,
            status: "ok",
            verifiedAt: null,
            spaces: [{ id: SPACE, name: SPACE }],
          },
          {
            id: "aaaa1111",
            at: "2026-11-09T02:30:00Z",
            bytesTotal: 0,
            node: NODE,
            status: "ok",
            verifiedAt: null,
            spaces: [{ id: SPACE, name: SPACE }],
          },
        ],
      },
    ]);
    const call = fake.calls[0];
    expect(call?.args).toEqual([
      "--json",
      "--no-lock",
      "-o",
      "s3.bucket-lookup=path",
      "snapshots",
      "--tag",
      "turnpanel",
    ]);
    expect(call?.env).toMatchObject({
      AWS_SECRET_ACCESS_KEY: "fictional-secret-key",
      AWS_DEFAULT_REGION: "auto",
    });
    expect(JSON.stringify(fake.calls.map((c) => c.args))).not.toMatch(/fictional-secret-key|amber birch/);
    // The password file is gone once restic is done.
    expect(readdirSync(deps.runDir).filter((f) => f !== "cache")).toEqual([]);
  });

  it("says a wrong recovery key plainly", async () => {
    const { deps } = organization();
    await expect(listRestorePoints(deps, target, { password: "not the key" })).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});

describe("restoring everything into an empty data folder", () => {
  it("refuses a folder that isn't empty, before touching the repository", async () => {
    const { deps, fake } = organization();
    const into = mkdtempSync(join(tmpdir(), "tp-data-"));
    writeFileSync(join(into, "cluster.db"), "an organization already");
    await expect(
      restoreEverything(deps, {
        target,
        secret: { recoveryKey: WORDS },
        snapshot: "latest",
        into,
        nodeSecretKey: randomBytes(32),
      }),
    ).rejects.toMatchObject({ code: "conflict", message: /isn't empty/ });
    expect(fake.calls).toEqual([]);
  });

  it("restores org/ and every space, re-keys the node and leaves every space paused with the banner", async () => {
    const { deps, dataKey } = organization();
    const into = join(mkdtempSync(join(tmpdir(), "tp-data-")), "data");
    const newKey = randomBytes(32);
    const steps: string[] = [];
    const result = await restoreEverything(deps, {
      target,
      secret: { recoveryKey: WORDS },
      snapshot: "latest",
      into,
      nodeSecretKey: newKey,
      progress: (s) => steps.push(s),
    });
    expect(result).toEqual({
      organizationId: ORG,
      snapshotId: "bbbb2222",
      at: "2026-11-10T02:30:00.000Z",
      spaces: [SPACE],
    });
    expect(readdirSync(into).sort()).toEqual(["cluster.db", "node", "secrets", "spaces"]);
    // The old machine's key file never lands in the data folder, and the data key now opens with this machine's key.
    expect(existsSync(join(into, SNAPSHOT_SECRET_KEY.replace("/org/", "")))).toBe(false);
    expect(readDataKey(into, newKey).equals(dataKey)).toBe(true);
    const cluster = new DatabaseSync(join(into, "cluster.db"));
    const settings = JSON.parse(
      (cluster.prepare("select settings from workspace").get() as { settings: string }).settings,
    );
    cluster.close();
    expect(settings.restored_from_backup).toEqual({ snapshotId: "bbbb2222", at: "2026-11-10T02:30:00.000Z" });
    const space = new DatabaseSync(join(into, "spaces", SPACE, "space.db"));
    const mark = space.prepare("select value from space_settings where key = 'restored_from'").get() as {
      value: string;
    };
    space.close();
    expect(JSON.parse(mark.value)).toMatchObject({ paused: true, how: "everything", snapshotId: "bbbb2222" });
    expect(readFileSync(join(into, "spaces", SPACE, "folder", "notes.md"), "utf8")).toBe("notes");
    expect(steps).toContain("Re-keying this machine");
  });

  it("restores a chosen restore point by its short id, and refuses one that isn't there", async () => {
    const { deps } = organization();
    const into = mkdtempSync(join(tmpdir(), "tp-data-"));
    const nodeSecretKey = randomBytes(32);
    await expect(
      restoreEverything(deps, {
        target,
        secret: { recoveryKey: WORDS },
        snapshot: "cccc",
        into,
        organizationId: ORG,
        nodeSecretKey,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      restoreEverything(deps, {
        target,
        secret: { recoveryKey: WORDS },
        snapshot: "aaaa",
        into,
        organizationId: ORG,
        nodeSecretKey,
      }),
    ).resolves.toMatchObject({ snapshotId: "aaaa1111" });
  });

  it("setup's staging is put in place at the next start, keeping what the fresh organization had aside", () => {
    const data = mkdtempSync(join(tmpdir(), "tp-data-"));
    writeFileSync(join(data, "cluster.db"), "fresh");
    mkdirSync(join(stagingFolder(data), "spaces"), { recursive: true });
    writeFileSync(join(stagingFolder(data), "cluster.db"), "restored");
    expect(applyStagedRestore(data)).toBeUndefined();
    // Without READY it was a restore cut short: thrown away, the organization untouched.
    expect(readFileSync(join(data, "cluster.db"), "utf8")).toBe("fresh");
    expect(existsSync(stagingFolder(data))).toBe(false);
    mkdirSync(join(stagingFolder(data), "spaces"), { recursive: true });
    writeFileSync(join(stagingFolder(data), "cluster.db"), "restored");
    const result: RestoreEverythingResult = {
      organizationId: ORG,
      snapshotId: "bbbb2222",
      at: "2026-11-10T02:30:00Z",
      spaces: [],
    };
    markStagingReady(data, result);
    expect(applyStagedRestore(data, new Date("2026-11-12T08:00:00Z"))).toEqual(result);
    expect(readFileSync(join(data, "cluster.db"), "utf8")).toBe("restored");
    expect(readFileSync(join(data, ".before-restore-2026-11-12T08-00-00-000Z", "cluster.db"), "utf8")).toBe(
      "fresh",
    );
    expect(existsSync(stagingFolder(data))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)(
    "a cut-short staging the service account can't remove is set aside for the engine, and the start goes on",
    () => {
      const data = mkdtempSync(join(tmpdir(), "tp-data-"));
      writeFileSync(join(data, "cluster.db"), "fresh");
      // A container space's files, written by restic as a member's subordinate uid.
      const locked = join(stagingFolder(data), "spaces", "spc_harbour", "disks", "data");
      mkdirSync(locked, { recursive: true });
      writeFileSync(join(locked, "a.txt"), "a member's file\n");
      chmodSync(locked, 0o555);
      expect(applyStagedRestore(data)).toBeUndefined();
      expect(readFileSync(join(data, "cluster.db"), "utf8")).toBe("fresh");
      expect(existsSync(stagingFolder(data))).toBe(false);
      // Where the backup engine's start removes it through the sandbox helper.
      const [left] = readdirSync(join(data, "run", "backups"));
      expect(left).toMatch(/^leftover-restore-staging-\d+$/);
      chmodSync(
        join(data, "run", "backups", left as string, "spaces", "spc_harbour", "disks", "data"),
        0o755,
      );
    },
  );
});

describe("setup's Restore from a backup routes", () => {
  function app(fresh: boolean) {
    const { deps } = organization();
    const dataDir = mkdtempSync(join(tmpdir(), "tp-data-"));
    let restarted = 0;
    let restoredFrom: { at: string; organizationName: string } | undefined;
    const http = createApp({
      registry: {} as never,
      auth: { authenticate: async () => null },
      trustedProxies: () => [],
      mount: (a) =>
        mountSetupRestore(a, {
          ...deps,
          dataDir,
          fresh: () => fresh,
          validSetupToken: (t) => t === "fictional-setup-token",
          nodeSecretKey: () => randomBytes(32),
          restart: () => void restarted++,
          restoredFrom: () => restoredFrom,
        }),
    });
    const post = (path: string, body: unknown, from = "127.0.0.1") =>
      http.request(
        path,
        { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } },
        { listener: "direct", remoteAddress: from },
      );
    const status = async () =>
      (
        await http.request("/api/v1/setup/restore", {}, { listener: "direct", remoteAddress: "127.0.0.1" })
      ).json();
    return {
      post,
      status,
      dataDir,
      restarted: () => restarted,
      afterRestart: (v: typeof restoredFrom) => {
        restoredFrom = v;
      },
    };
  }

  it("opens the repository from this machine, or from elsewhere with the setup link", async () => {
    const { post } = app(true);
    const body = { ...target, recoveryKey: WORDS };
    const res = await post("/api/v1/setup/restore/open", body);
    expect(res.status).toBe(200);
    const opened = (await res.json()) as { openId: string; organizations: { id: string; name: string }[] };
    expect(opened.openId).toMatch(/^opn_/);
    expect(opened.organizations.map((o) => o.name)).toEqual(["Northwind Studio"]);
    expect((await post("/api/v1/setup/restore/open", body, "203.0.113.9")).status).toBe(403);
    expect(
      (
        await post(
          "/api/v1/setup/restore/open",
          { ...body, setupToken: "fictional-setup-token" },
          "203.0.113.9",
        )
      ).status,
    ).toBe(200);
  });

  it("refuses once the organization holds something", async () => {
    const { post } = app(false);
    expect((await post("/api/v1/setup/restore/open", { ...target, recoveryKey: WORDS })).status).toBe(409);
    expect(
      (
        await post("/api/v1/setup/restore/start", {
          openId: "opn_x",
          organizationId: ORG,
          snapshotId: "latest",
        })
      ).status,
    ).toBe(409);
  });

  it("restores into the staging folder, restarts, and answers done with the restore point's time afterwards", async () => {
    const { post, status, dataDir, restarted, afterRestart } = app(true);
    expect(await status()).toMatchObject({ state: "idle", restoredFrom: null });
    const { openId } = (await (
      await post("/api/v1/setup/restore/open", { ...target, recoveryKey: WORDS })
    ).json()) as { openId: string };
    const res = await post("/api/v1/setup/restore/start", {
      openId,
      organizationId: ORG,
      snapshotId: "bbbb2222",
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ state: "running", organizationName: "Northwind Studio" });
    for (let i = 0; i < 100 && restarted() === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(restarted()).toBe(1);
    expect(await status()).toMatchObject({ state: "running", restoredFrom: "2026-11-10T02:30:00.000Z" });
    expect(existsSync(join(stagingFolder(dataDir), "READY"))).toBe(true);
    // A new process after the restart: the banner's answer comes from the restored organization.
    const next = app(false);
    next.afterRestart({ at: "2026-11-10T02:30:00.000Z", organizationName: "Northwind Studio" });
    expect(await next.status()).toEqual({
      state: "done",
      phase: null,
      filesDone: 0,
      bytesDone: 0,
      bytesTotal: null,
      error: null,
      restoredFrom: "2026-11-10T02:30:00.000Z",
      organizationName: "Northwind Studio",
    });
    afterRestart(undefined);
  });

  it("asks to open the repository again when the opened one is unknown", async () => {
    const { post } = app(true);
    expect(
      (
        await post("/api/v1/setup/restore/start", {
          openId: "opn_unknown",
          organizationId: ORG,
          snapshotId: "latest",
        })
      ).status,
    ).toBe(404);
  });
});
