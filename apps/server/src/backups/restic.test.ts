import { chmodSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { FakeRestic } from "../testing/fake-restic.js";
import { forgetArgs, NodeResticSpawner, ResticRunner, resticError, resticRuntimeEnv } from "./restic.js";

const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYFAKEKEY";

function setup(o: { pathStyle?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tp-restic-"));
  const fake = new FakeRestic();
  const restic = new ResticRunner({
    repo: {
      repository: "s3:https://s3.example.test/backups-bucket/turnpanel/wsp_1",
      password: "the repository password",
      s3: {
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: SECRET,
        region: "eu-west-1",
        pathStyle: o.pathStyle ?? false,
      },
    },
    runner: fake,
    baseEnv: { PATH: "/usr/bin", HOME: "/home/sam" },
    runDir: join(dir, "run", "backups"),
    cacheDir: join(dir, "cache", "restic"),
  });
  return { dir, fake, restic };
}

describe("restic", () => {
  it("passes the repository and its credentials in the environment only, the password through a 0600 file", async () => {
    const { dir, fake, restic } = setup({ pathStyle: true });
    await restic.init();
    const call = fake.calls[0];
    expect(call?.command).toBe("init");
    expect(call?.env.RESTIC_REPOSITORY).toBe("s3:https://s3.example.test/backups-bucket/turnpanel/wsp_1");
    expect(call?.env.AWS_ACCESS_KEY_ID).toBe("AKIDEXAMPLE");
    expect(call?.env.AWS_SECRET_ACCESS_KEY).toBe(SECRET);
    expect(call?.env.AWS_DEFAULT_REGION).toBe("eu-west-1");
    expect(call?.env.RESTIC_PASSWORD).toBeUndefined();
    expect(call?.password).toBe("the repository password");
    expect(call?.passwordFileMode).toBe(0o600);
    expect(call?.env.RESTIC_PASSWORD_FILE?.startsWith(join(dir, "run", "backups"))).toBe(true);
    // Nothing secret on the command line, and path style as an option.
    expect(call?.args.join(" ")).not.toContain(SECRET);
    expect(call?.args.join(" ")).not.toContain("the repository password");
    expect(call?.args).toEqual(expect.arrayContaining(["-o", "s3.bucket-lookup=path", "--json"]));
    // The password file is gone once the command ended.
    expect(readdirSync(join(dir, "run", "backups"))).toEqual([]);
  });

  it("bounds restic's memory for the machine, and the host's own settings win", async () => {
    const gib = 1024 * 1024 * 1024;
    // A 4 GB Solo with 2 processors, a 16 GB server with 16, and a tiny one.
    expect(resticRuntimeEnv({ memory: 4 * gib, processors: 2 })).toEqual({
      GOMAXPROCS: "2",
      GOGC: "50",
      GOMEMLIMIT: "512MiB",
    });
    expect(resticRuntimeEnv({ memory: 16 * gib, processors: 16 })).toEqual({
      GOMAXPROCS: "4",
      GOGC: "50",
      GOMEMLIMIT: "1024MiB",
    });
    expect(resticRuntimeEnv({ memory: 1 * gib, processors: 1 })).toMatchObject({
      GOMAXPROCS: "1",
      GOMEMLIMIT: "256MiB",
    });
    const { fake, restic } = setup();
    await restic.init();
    expect(fake.calls[0]?.env).toMatchObject({ GOGC: "50" });
    expect(fake.calls[0]?.env.GOMEMLIMIT).toMatch(/^\d+MiB$/);
    const own = new ResticRunner({
      repo: { repository: "/srv/fictional-repo", password: "the repository password" },
      runner: fake,
      baseEnv: { PATH: "/usr/bin", GOMEMLIMIT: "200MiB" },
      runDir: join(tmpdir(), "tp-restic-own-env"),
      cacheDir: join(tmpdir(), "tp-restic-own-env-cache"),
    });
    await own.snapshots();
    expect(fake.calls.at(-1)?.env.GOMEMLIMIT).toBe("200MiB");
  });

  it("parses a backup's progress and summary, and treats exit 3 as a partial restore point", async () => {
    const { fake, restic } = setup();
    fake.seed(["the repository password"]);
    const progress: number[] = [];
    fake.answer("backup", () => ({
      code: 3,
      stdout: [
        JSON.stringify({
          message_type: "status",
          percent_done: 0.25,
          total_files: 4,
          files_done: 1,
          total_bytes: 400,
          bytes_done: 100,
          seconds_remaining: 9,
        }),
        JSON.stringify({
          message_type: "error",
          error: { message: "open /x: permission denied" },
          during: "archival",
          item: "/view/spaces/spc_1/space/secret.txt",
        }),
        JSON.stringify({
          message_type: "summary",
          files_new: 3,
          files_changed: 1,
          files_unmodified: 0,
          data_added: 400,
          data_added_packed: 200,
          total_files_processed: 4,
          total_bytes_processed: 400,
          total_duration: 1.5,
          snapshot_id: "a".repeat(64),
        }),
      ].join("\n"),
    }));
    const summary = await restic.backup({
      paths: ["manifest.json", "org", "spaces"],
      cwd: "/view",
      tags: ["turnpanel", "run:bkr_1"],
      host: "node_1",
      onProgress: (p) => progress.push(p.percentDone),
    });
    expect(summary).toMatchObject({
      snapshotId: "a".repeat(64),
      partial: true,
      dataAdded: 400,
      dataAddedPacked: 200,
      totalFiles: 4,
    });
    expect(summary.errors).toEqual([
      {
        item: "/view/spaces/spc_1/space/secret.txt",
        during: "archival",
        message: "open /x: permission denied",
      },
    ]);
    expect(progress).toEqual([0.25]);
    const args = fake.last("backup")?.args ?? [];
    expect(args.slice(args.indexOf("--") + 1)).toEqual(["manifest.json", "org", "spaces"]);
    expect(args).toEqual(
      expect.arrayContaining(["--host", "node_1", "--tag", "turnpanel", "--tag", "run:bkr_1"]),
    );
    expect(fake.last("backup")?.cwd).toBe("/view");
  });

  it("turns restic's exit codes into ApiErrors", async () => {
    const { fake, restic } = setup();
    expect(await restic.exists()).toBe(false);
    fake.seed(["another password"]);
    await expect(restic.exists()).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "wrong_password", resticExit: 12 },
    });
    fake.seed(["the repository password"]);
    fake.failNext(
      "snapshots",
      11,
      "Fatal: unable to create lock in backend: repository is already locked by PID 7\n",
    );
    await expect(restic.snapshots()).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "locked" },
    });
    fake.failNext("snapshots", 1, "Fatal: unable to open repository: 403 Forbidden: AccessDenied\n");
    await expect(restic.snapshots()).rejects.toMatchObject({
      code: "unavailable",
      details: { reason: "credentials" },
    });
    expect(resticError(2, "panic: runtime error", "listing")).toMatchObject({ code: "internal" });
    expect(resticError(10, "", "x")).toBeInstanceOf(ApiError);
  });

  it("adds, lists and removes key slots, reading the new password from a file", async () => {
    const { fake, restic } = setup();
    fake.seed(["the repository password"]);
    const id = await restic.keyAdd("abandon ability able");
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(fake.last("key add")?.args.join(" ")).not.toContain("abandon");
    const keys = await restic.keyList();
    expect(keys.map((k) => k.id)).toContain(id);
    expect(keys.find((k) => k.current)?.id).not.toBe(id);
    await restic.keyRemove(id);
    expect((await restic.keyList()).map((k) => k.id)).not.toContain(id);
  });

  it("re-tags a snapshot and answers with its new id, and dumps a file", async () => {
    const { fake, restic } = setup();
    fake.seed(["the repository password"]);
    fake.snapshots.push({
      id: "b".repeat(64),
      time: "2026-11-12T02:30:00Z",
      hostname: "node_1",
      tags: ["turnpanel"],
      paths: [],
      files: new Map([["/manifest.json", Buffer.from('{"format":1}')]]),
    });
    const { stream, done } = restic.dump("b".repeat(64), "/manifest.json");
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(c as Buffer);
    await done;
    expect(Buffer.concat(chunks).toString()).toBe('{"format":1}');
    const next = await restic.tag("b".repeat(64), { add: ["pinned"] });
    expect(next).not.toBe("b".repeat(64));
    expect((await restic.snapshots({ tags: ["pinned"] }))[0]?.id).toBe(next);
    expect(fake.last("snapshots")?.args).toContain("--no-lock");
  });

  it("keeps a node's TurnPanel snapshots by the plan, pinned ones always", () => {
    expect(
      forgetArgs({
        daily: 14,
        weekly: 8,
        monthly: 0,
        tags: ["turnpanel"],
        host: "node_1",
        keepTags: ["pinned"],
        prune: true,
      }),
    ).toEqual([
      "forget",
      "--retry-lock",
      "2m",
      "--group-by",
      "host",
      "--tag",
      "turnpanel",
      "--host",
      "node_1",
      "--keep-last",
      "1",
      "--keep-daily",
      "14",
      "--keep-weekly",
      "8",
      "--keep-tag",
      "pinned",
      "--prune",
    ]);
  });

  it("refuses binds without the user-namespace helper", async () => {
    const { restic } = setup();
    await expect(
      restic.backup({
        paths: ["org"],
        cwd: "/v",
        tags: [],
        host: "n",
        binds: [{ source: "/a", target: "/v/org" }],
      }),
    ).rejects.toThrow(/user-namespace/);
  });

  it("runs restic through turnpanel-sandbox userns with the binds and folder when the helper can", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-runner-"));
    // A stand-in helper that prints what it was given.
    const helper = join(dir, "turnpanel-sandbox");
    writeFileSync(helper, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    chmodSync(helper, 0o755);
    const runner = new NodeResticSpawner({ binary: "/opt/turnpanel/bin/restic", sandboxBinary: helper });
    expect(runner.userNamespace).toBe(true);
    const child = runner.spawn({
      args: ["--json", "backup", "--", "org"],
      env: { PATH: "/usr/bin:/bin" },
      cwd: dir,
      binds: [{ source: "/srv/data/cluster.db.copy", target: `${dir}/org/cluster.db` }],
    });
    let out = "";
    child.stdout.on("data", (c: Buffer) => {
      out += c.toString();
    });
    expect((await child.exited).code).toBe(0);
    expect(out.trim().split("\n")).toEqual([
      "userns",
      "--bind",
      `/srv/data/cluster.db.copy:${dir}/org/cluster.db`,
      "--chdir",
      dir,
      "--",
      "/opt/turnpanel/bin/restic",
      "--json",
      "backup",
      "--",
      "org",
    ]);
  });

  it("says so when restic can't be started", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-runner-"));
    const restic = new ResticRunner({
      repo: { repository: dir, password: "pw" },
      runner: new NodeResticSpawner({ binary: join(dir, "no-restic-here") }),
      baseEnv: {},
      runDir: join(dir, "run"),
      cacheDir: join(dir, "cache"),
    });
    await expect(restic.snapshots()).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("couldn't start restic"),
    });
  });
});

describe("restic's errors in plain words", () => {
  it("says the error a --json run wrote, not only how many there were", () => {
    const stderr = [
      '{"message_type":"error","error":{"message":"chmod /restore/srv: operation not permitted"},"during":"restore","item":"/srv"}',
      '{"message_type":"error","error":{"message":"lchown /restore/x: invalid argument"},"during":"restore","item":"/x"}',
      '{"message_type":"exit_error","code":1,"message":"Fatal: There were 2 errors"}',
    ].join("\n");
    expect(resticError(1, stderr, "restoring").message).toBe(
      "restic failed while restoring: chmod /restore/srv: operation not permitted (and 1 more)",
    );
    expect(resticError(1, "Fatal: unable to open config file\n", "restoring").message).toBe(
      "restic failed while restoring: unable to open config file",
    );
  });
});
