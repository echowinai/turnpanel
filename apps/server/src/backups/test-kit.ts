import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeRestic } from "../testing/fake-restic.js";
import { SnapshotBrowser } from "./browse.js";
import { ResticRunner, repositoryFromEnv } from "./restic.js";
import type { BackupSnapshotRef, BackupsStore, ResticFactory } from "./store.js";
import { resticOps } from "./store-impl.js";

/** Fictional organization for the backups tests: Alpha (a container space), Beta (a VM), Computer. */
export const ALPHA = "spc_alpha";
export const BETA = "spc_beta";
export const COMPUTER = "spc_computer";
export const PASSWORD = "fictional repository password";

export const SNAPSHOT: BackupSnapshotRef = {
  id: "snp_one",
  targetId: "tgt_bucket",
  resticId: "a1b2c3d4",
  at: "2026-11-10T02:30:00.000Z",
  status: "ok",
  spaces: [
    { id: ALPHA, name: "Alpha", kind: "regular", sandbox: "container" },
    { id: BETA, name: "Beta", kind: "regular", sandbox: "vm" },
    { id: COMPUTER, name: "Computer", kind: "super" },
  ],
};

export const TREE: Record<string, string | null> = {
  "/manifest.json": JSON.stringify({
    format: 1,
    organization: { id: "wsp_northwind", name: "Northwind Studio" },
  }),
  [`/spaces/${ALPHA}/folder/notes.md`]: "# Notes from the restore point",
  [`/spaces/${ALPHA}/folder/skills`]: null,
  [`/spaces/${ALPHA}/folder/skills/drafting.md`]: "drafting skill",
  [`/spaces/${ALPHA}/folder/empty`]: null,
  [`/spaces/${ALPHA}/disks/data/work/app/report.pdf`]: "%PDF-1.7 fictional report",
  [`/spaces/${ALPHA}/disks/data/work/app/index.ts`]: "export const answer = 42;",
  [`/spaces/${ALPHA}/space.db`]: "sqlite",
  [`/spaces/${BETA}/folder/plan.txt`]: "Beta's plan",
  [`/spaces/${BETA}/disks/data.img`]: "IMAGE",
  [`/spaces/${COMPUTER}/work/todo.txt`]: "computer todo",
};

/** What the fake repository holds: who opens it, and its restore points with their files. */
export interface KitFixture {
  password: string;
  snapshots: { id: string; time: string; tags?: string[]; hostname?: string }[];
  /** Per restic snapshot id: path to content (`base64:...` for bytes), or null for a folder. */
  trees: Record<string, Record<string, string | null>>;
}

export function fixture(): KitFixture {
  return {
    password: PASSWORD,
    snapshots: [{ id: SNAPSHOT.resticId, time: SNAPSHOT.at, tags: ["turnpanel", `space:${ALPHA}`] }],
    trees: { [SNAPSHOT.resticId]: TREE },
  };
}

/** The engine's fake restic, holding a fixture's restore points. */
export function fakeFrom(f: KitFixture): FakeRestic {
  const fake = new FakeRestic().seed([f.password]);
  for (const s of f.snapshots) fake.addSnapshot(s, f.trees[s.id] ?? {});
  return fake;
}

/** A store with one restore point, the engine's fake restic behind a real `ResticRunner`, and a browser over them. */
export function backupsKit(f: KitFixture = fixture(), opts: { password?: string } = {}) {
  const fake = fakeFrom(f);
  const dir = mkdtempSync(join(tmpdir(), "tp-backups-"));
  const passwordFile = join(dir, "password");
  writeFileSync(passwordFile, opts.password ?? f.password, { mode: 0o600 });
  const snapshots = [SNAPSHOT];
  const store: BackupsStore = {
    getTarget: (id) => (id === SNAPSHOT.targetId ? { id, name: "Fictional bucket", kind: "s3" } : undefined),
    getSnapshot: (id) => snapshots.find((s) => s.id === id),
    listSnapshots: (filter = {}) =>
      snapshots.filter((s) => !filter.spaceId || s.spaces.some((sp) => sp.id === filter.spaceId)),
    repositoryEnv: async () => ({
      RESTIC_REPOSITORY: "s3:https://s3.example.test/fictional-bucket/turnpanel/wsp_northwind",
      RESTIC_PASSWORD_FILE: passwordFile,
      AWS_ACCESS_KEY_ID: "AKIAFICTIONAL",
      AWS_SECRET_ACCESS_KEY: "fictional-secret-key",
    }),
  };
  const usernsCalls: boolean[] = [];
  const restic: ResticFactory = (env, opts) => {
    usernsCalls.push(opts?.userns === true);
    return resticOps(
      new ResticRunner({
        repo: repositoryFromEnv(env),
        runner: fake,
        baseEnv: {},
        runDir: join(dir, "run"),
        cacheDir: join(dir, "cache"),
      }),
    );
  };
  const browser = new SnapshotBrowser({ store, restic });
  return { fake, store, restic, browser, dir, usernsCalls };
}
