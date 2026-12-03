import { readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import { Database } from "../storage/database.js";
import { backupFixture } from "../testing/backup-fixture.js";
import { FakeRestic } from "../testing/fake-restic.js";
import { BackupService } from "./service.js";
import { EngineBackupsStore } from "./store-impl.js";
import { passwordName } from "./targets.js";

async function setup() {
  const fixture = backupFixture();
  const db = Database.openMemory("cluster");
  const clock = () => new Date("2026-11-12T02:30:00Z");
  const secrets = new WorkspaceSecrets(db, Buffer.alloc(32, 3), clock);
  const fake = new FakeRestic();
  fake.clock = clock;
  const service = new BackupService({
    db,
    secrets,
    dataDir: fixture.dataDir,
    nodeId: "node_fixture",
    version: "1.2.3",
    organization: () => ({ id: "wsp_fixture", name: "Harbour Light Studio" }),
    runner: fake,
    baseEnv: { PATH: "/usr/bin" },
    spaces: () => fixture.spaces,
    fetch: async () => ({ status: 200, text: async () => "" }),
    clock,
  });
  const { target } = await service.addTarget(
    {
      name: "Office bucket",
      endpoint: "https://s3.example.test",
      region: "eu-west-1",
      bucket: "harbour-backups",
      prefix: "office",
      pathStyle: true,
      accessKeyId: "AKIDFICTIONAL",
      secretAccessKey: "fictional-secret-access-key",
    },
    "usr_ada",
  );
  const run = await service.startRun(target.id, "manual").wait;
  return { service, secrets, fake, target, run, store: new EngineBackupsStore(service) };
}

describe("EngineBackupsStore", () => {
  it("answers targets and restore points from the index, with the manifest's paths", async () => {
    const t = await setup();
    expect(t.store.getTarget(t.target.id)).toEqual({ id: t.target.id, name: "Office bucket", kind: "s3" });
    expect(t.store.getTarget("bkt_missing")).toBeUndefined();
    const list = t.store.listSnapshots();
    expect(list).toHaveLength(1);
    const ref = list[0];
    expect(ref).toMatchObject({ id: t.run.snapshotId, targetId: t.target.id, status: "ok" });
    expect(ref?.resticId).toBe(t.fake.snapshots[0]?.id);
    const container = ref?.spaces.find((s) => s.id === "spc_container");
    expect(container?.paths).toEqual({
      "/space": "/spaces/spc_container/folder",
      "/data": "/spaces/spc_container/disks/data",
    });
    expect(ref?.spaces.find((s) => s.id === "spc_vm")?.paths?.["/data"]).toEqual({
      image: "/spaces/spc_vm/disks/data.img",
    });
    expect(ref?.spaces.find((s) => s.id === "spc_computer")?.paths?.["/work"]).toBe(
      "/spaces/spc_computer/work",
    );
    expect(t.store.getSnapshot(t.run.snapshotId as string)).toEqual(ref);
    expect(t.store.getSnapshot("rsp_missing")).toBeUndefined();
    expect(t.store.listSnapshots({ spaceId: "spc_vm" })).toHaveLength(1);
    expect(t.store.listSnapshots({ spaceId: "spc_elsewhere" })).toHaveLength(0);
    expect(t.store.listSnapshots({ targetId: "bkt_other" })).toHaveLength(0);
  });

  it("hands out the repository's environment with the password in a 0600 file, and runs restic over it", async () => {
    const t = await setup();
    const env = await t.store.repositoryEnv(t.target.id);
    expect(env.RESTIC_REPOSITORY).toBe(
      "s3:https://s3.example.test/harbour-backups/office/turnpanel/wsp_fixture",
    );
    expect(env.AWS_ACCESS_KEY_ID).toBe("AKIDFICTIONAL");
    expect(env.AWS_SECRET_ACCESS_KEY).toBe("fictional-secret-access-key");
    expect(env.AWS_DEFAULT_REGION).toBe("eu-west-1");
    const file = env.RESTIC_PASSWORD_FILE as string;
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe(t.secrets.reveal(passwordName(t.target.id)));

    const ops = t.store.restic()(env);
    const ref = t.store.listSnapshots()[0];
    const nodes = await ops.ls(ref?.resticId as string, "/spaces/spc_container/folder");
    expect(nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "plan.md",
          type: "file",
          path: "/spaces/spc_container/folder/plan.md",
        }),
      ]),
    );
    const ls = t.fake.last("ls");
    expect(ls?.env.RESTIC_PASSWORD_FILE).toBe(file);
    expect(ls?.args).toEqual(expect.arrayContaining(["-o", "s3.bucket-lookup=path"]));
    expect(ls?.args.join(" ")).not.toContain("fictional-secret");
    // The store's file is the store's: a command leaves it in place.
    expect(readFileSync(file, "utf8")).toBe(t.secrets.reveal(passwordName(t.target.id)));

    const chunks: Buffer[] = [];
    for await (const c of ops.dump(ref?.resticId as string, "/spaces/spc_container/folder/plan.md"))
      chunks.push(Buffer.from(c));
    expect(Buffer.concat(chunks).toString("utf8")).toBe("# Plan\n");
  });
});
