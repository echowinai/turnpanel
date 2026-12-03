import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { areasOf, type DiskImageReader, locate, SnapshotBrowser } from "./browse.js";
import { ALPHA, BETA, backupsKit, COMPUTER, PASSWORD, SNAPSHOT } from "./test-kit.js";
import { parseLsP } from "./vm-image.js";

const alpha = SNAPSHOT.spaces[0] as (typeof SNAPSHOT.spaces)[number];
const beta = SNAPSHOT.spaces[1] as (typeof SNAPSHOT.spaces)[number];
const computer = SNAPSHOT.spaces[2] as (typeof SNAPSHOT.spaces)[number];

async function text(r: Readable): Promise<string> {
  const parts: Buffer[] = [];
  for await (const c of r) parts.push(Buffer.from(c as Buffer));
  return Buffer.concat(parts).toString("utf8");
}

describe("mapping a space's paths to the restore point", () => {
  it("puts /space, /data and /work where each kind of space keeps them", () => {
    expect(locate(alpha, "/space/notes.md")).toMatchObject({
      kind: "tree",
      snapshotPath: `/spaces/${ALPHA}/folder/notes.md`,
    });
    expect(locate(alpha, "/work/app")).toMatchObject({
      kind: "tree",
      snapshotPath: `/spaces/${ALPHA}/disks/data/work/app`,
    });
    expect(locate(alpha, "/data")).toMatchObject({
      kind: "tree",
      snapshotPath: `/spaces/${ALPHA}/disks/data`,
    });
    // A VM's data is its disk image; /work is the work folder on it.
    expect(locate(beta, "/data/home")).toMatchObject({
      kind: "image",
      image: `/spaces/${BETA}/disks/data.img`,
      inner: "/home",
    });
    expect(locate(beta, "/work/site")).toMatchObject({ kind: "image", inner: "/work/site" });
    expect(locate(computer, "/work/todo.txt")).toMatchObject({
      kind: "tree",
      snapshotPath: `/spaces/${COMPUTER}/work/todo.txt`,
    });
    expect(Object.keys(areasOf(computer)).sort()).toEqual(["space", "work"]);
  });

  it("follows the manifest's own paths when it gives them", () => {
    const moved = { ...alpha, paths: { "/space": "/spaces/x/elsewhere" } };
    expect(locate(moved, "/space/a")).toMatchObject({ snapshotPath: "/spaces/x/elsewhere/a" });
  });

  it("never leaves the space's own areas", () => {
    expect(() => locate(alpha, "/space/../../etc/passwd")).toThrow(/isn't a path a restore point holds/);
    expect(() => locate(alpha, "/etc/passwd")).toThrow(/isn't a path/);
    expect(() => locate(alpha, "space/notes.md")).toThrow(/Give a path in the space/);
    expect(locate(alpha, "/space/a/../notes.md")).toMatchObject({
      snapshotPath: `/spaces/${ALPHA}/folder/notes.md`,
    });
    expect(() => locate(computer, "/data/x")).toThrow(/isn't in this restore point/);
  });
});

describe("browsing", () => {
  it("lists a folder with restic ls under the space's own paths, and caches it per restore point", async () => {
    const { browser, fake } = backupsKit();
    const listed = await browser.browse(SNAPSHOT.id, ALPHA, "/space");
    expect(listed.path).toBe("/space");
    expect(listed.entries.map((e) => [e.name, e.type])).toEqual([
      ["empty", "dir"],
      ["notes.md", "file"],
      ["skills", "dir"],
    ]);
    expect(listed.entries.find((e) => e.name === "notes.md")).toMatchObject({
      size: 30,
      mode: "-rw-------",
      mtime: SNAPSHOT.at,
    });
    await browser.browse(SNAPSHOT.id, ALPHA, "/space/");
    const ls = fake.calls.filter((c) => c.command === "ls");
    expect(ls).toHaveLength(1);
    expect(ls[0]?.args).toEqual([
      "--json",
      "--no-lock",
      "ls",
      SNAPSHOT.resticId,
      "--",
      `/spaces/${ALPHA}/folder`,
    ]);
  });

  it("keeps the repository's credentials in the environment, never on the command line", async () => {
    const { browser, fake } = backupsKit();
    await browser.browse(SNAPSHOT.id, ALPHA, "/work/app");
    const call = fake.calls[0];
    expect(call?.env.AWS_SECRET_ACCESS_KEY).toBe("fictional-secret-key");
    expect(call?.env.RESTIC_PASSWORD_FILE).toBeTruthy();
    expect(JSON.stringify(call?.args)).not.toMatch(/fictional-secret-key|AKIAFICTIONAL|password/);
  });

  it("lists the areas at the top, an empty folder as empty, and refuses files and missing paths", async () => {
    const { browser } = backupsKit();
    expect((await browser.browse(SNAPSHOT.id, ALPHA, "/")).entries.map((e) => e.name)).toEqual([
      "data",
      "space",
      "work",
    ]);
    expect((await browser.browse(SNAPSHOT.id, ALPHA, "/space/empty")).entries).toEqual([]);
    await expect(browser.browse(SNAPSHOT.id, ALPHA, "/space/notes.md")).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(browser.browse(SNAPSHOT.id, ALPHA, "/space/missing")).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(browser.browse(SNAPSHOT.id, "spc_other", "/space")).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(browser.browse("snp_missing", ALPHA, "/space")).rejects.toMatchObject({ code: "not_found" });
  });

  it("says a wrong repository password plainly", async () => {
    const kit = backupsKit(undefined, { password: `not ${PASSWORD}` });
    await expect(kit.browser.browse(SNAPSHOT.id, ALPHA, "/space")).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("reads a VM's data from its disk image", async () => {
    const { store, restic } = backupsKit();
    const seen: string[] = [];
    const images: DiskImageReader = {
      list: async (ref, inner) => {
        seen.push(`${ref.image}:${inner}`);
        return [{ name: "site", type: "dir", size: 0, mtime: "", mode: "drwxrwxr-x" }];
      },
      open: async () => Readable.from([Buffer.from("tar")]),
    };
    const browser = new SnapshotBrowser({ store, restic, images });
    expect((await browser.browse(SNAPSHOT.id, BETA, "/work")).entries.map((e) => e.name)).toEqual(["site"]);
    expect(seen).toEqual([`/spaces/${BETA}/disks/data.img:/work`]);
    const opened = await browser.open(SNAPSHOT.id, BETA, "/work/site");
    expect(opened).toMatchObject({ name: "site.tar", as: "tar" });
  });

  it("opens a file as its bytes and a folder as a zip, streamed from restic dump", async () => {
    const { browser, fake } = backupsKit();
    const file = await browser.open(SNAPSHOT.id, ALPHA, "/work/app/report.pdf");
    expect(file).toMatchObject({ name: "report.pdf", as: "file", size: 25 });
    expect(await text(file.body)).toBe("%PDF-1.7 fictional report");
    const folder = await browser.open(SNAPSHOT.id, ALPHA, "/work/app");
    expect(folder).toMatchObject({ name: "app.zip", as: "zip" });
    // Named from the folder asked for, not by the restore point's own layout.
    expect(await text(folder.body)).toBe("PK-FAKE-ZIP\napp/index.ts\napp/report.pdf");
    expect(fake.calls.find((c) => c.args.includes("--archive"))?.args).toEqual([
      "--no-lock",
      "dump",
      "--archive",
      "zip",
      "--",
      `${SNAPSHOT.resticId}:/spaces/${ALPHA}/disks/data/work`,
      "/app",
    ]);
  });

  it("downloads a whole area with its entries at the zip's top", async () => {
    const { browser } = backupsKit();
    const area = await browser.open(SNAPSHOT.id, ALPHA, "/space");
    expect(area).toMatchObject({ name: "space.zip", as: "zip" });
    const names = (await text(area.body)).split("\n").slice(1);
    expect(names.length).toBeGreaterThan(0);
    for (const n of names) expect(n).not.toMatch(/^(spaces|folder)\//);
  });
});

describe("modes as ls shows them", () => {
  it("writes the type, the permissions and the special bits", async () => {
    const { modeString } = await import("./browse.js");
    expect(modeString("dir", 0o2775)).toBe("drwxrwsr-x");
    expect(modeString("file", 0o4755)).toBe("-rwsr-xr-x");
    expect(modeString("dir", 0o1777)).toBe("drwxrwxrwt");
    expect(modeString("file", 0o600)).toBe("-rw-------");
  });
});

describe("debugfs listings", () => {
  it("parses ls -p, leaving out . .., lost+found and sockets", () => {
    const out = [
      "/2/040755/0/0/.//",
      "/2/040755/0/0/..//",
      "/11/040700/0/0/lost+found//",
      "/12/040775/0/1000/work//",
      "/13/100644/1001/1001/notes (draft).txt/42/",
      "/14/120777/0/0/latest/6/",
      "/15/140755/0/0/agent.sock/0/",
    ].join("\n");
    expect(parseLsP(out)).toEqual([
      { name: "latest", type: "symlink", size: 6, mtime: "", mode: "lrwxrwxrwx" },
      { name: "notes (draft).txt", type: "file", size: 42, mtime: "", mode: "-rw-r--r--" },
      { name: "work", type: "dir", size: 0, mtime: "", mode: "drwxrwxr-x" },
    ]);
  });
});
