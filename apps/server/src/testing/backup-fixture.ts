import {
  closeSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LayoutSpace } from "../backups/layout.js";

/**
 * A fictional organization's data folder for backup tests: the cluster database, a node identity with old and new
 * logs and the add-on, an audit folder with its index, a container space with a data folder and an app database,
 * a VM space with a sparse data disk, and Computer with /work.
 */
export function backupFixture(): { dataDir: string; spaces: LayoutSpace[]; root: string } {
  const root = mkdtempSync(join(tmpdir(), "tp-backup-fixture-"));
  const dataDir = join(root, "data");
  const file = (p: string, text: string) => {
    mkdirSync(join(dataDir, p, ".."), { recursive: true });
    writeFileSync(join(dataDir, p), text);
  };
  const db = (p: string, rows: string[]) => {
    mkdirSync(join(dataDir, p, ".."), { recursive: true });
    const d = new DatabaseSync(join(dataDir, p));
    d.exec("pragma journal_mode = wal");
    d.exec("create table schema_migrations (version integer primary key, name text, applied_at text)");
    d.exec("insert into schema_migrations values (1, 'init', '2026-11-01T00:00:00Z')");
    d.exec("create table notes (text text)");
    for (const r of rows) d.prepare("insert into notes values (?)").run(r);
    d.close();
  };
  db("cluster.db", ["Harbour Light Studio"]);
  file("node/node.json", '{"id":"node_fixture"}');
  file("node/node.key", "fictional key");
  file("node/logs/server.log", "today\n");
  file("node/logs/server.log.9", "long ago\n");
  const old = new Date("2026-10-01T00:00:00Z");
  utimesSync(join(dataDir, "node/logs/server.log.9"), old, old);
  file("node/addon/turnpanel-addon", "binary");
  file("audit/node_fixture/segment-0001.jsonl", "{}\n");
  db("audit/node_fixture/index.sqlite", []);
  file("turnpanel.toml", 'variant = "server"\n');
  file("images/base-1.img", "image");
  file("models/model.gguf", "weights");
  file("run/state.json", "{}");
  db("spaces/spc_container/space.db", ["Pier notes"]);
  file("spaces/spc_container/folder/plan.md", "# Plan\n");
  file("spaces/spc_container/disks/data/projects/site/index.html", "<h1>Lighthouse</h1>\n");
  db("spaces/spc_container/apps/app_tides.sqlite", ["high tide"]);
  file("spaces/spc_container/apps/app_tides.build/index.html", "<p>tides</p>");
  db("spaces/spc_vm/space.db", []);
  file("spaces/spc_vm/folder/readme.txt", "hello\n");
  mkdirSync(join(dataDir, "spaces/spc_vm/disks"), { recursive: true });
  writeFileSync(join(dataDir, "spaces/spc_vm/disks/data.img"), Buffer.alloc(0));
  // A sparse 8 MiB disk with one non-zero MiB.
  const fd = join(dataDir, "spaces/spc_vm/disks/data.img");
  const h = openSync(fd, "r+");
  writeSync(h, Buffer.alloc(1024 * 1024, 7), 0, 1024 * 1024, 2 * 1024 * 1024);
  ftruncateSync(h, 8 * 1024 * 1024);
  closeSync(h);
  db("super/node_fixture/space.db", []);
  file("super/node_fixture/folder/notes.md", "computer\n");
  file("super/node_fixture/work/report.txt", "quarterly\n");
  const spaces: LayoutSpace[] = [
    {
      id: "spc_container",
      name: "Pier",
      kind: "regular",
      sandbox: "container",
      icon: "P",
      dir: join(dataDir, "spaces/spc_container"),
    },
    {
      id: "spc_vm",
      name: "Harbour",
      kind: "regular",
      sandbox: "vm",
      icon: null,
      dir: join(dataDir, "spaces/spc_vm"),
    },
    {
      id: "spc_computer",
      name: "Computer",
      kind: "super",
      sandbox: "host",
      icon: null,
      dir: join(dataDir, "super/node_fixture"),
    },
  ];
  return { dataDir, spaces, root };
}
