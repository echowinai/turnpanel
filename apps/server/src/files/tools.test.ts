import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileTools, type Principal } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { FakeFacts, MemoryAudit } from "../testing/fakes.js";
import { SpaceFiles } from "./space-files.js";
import { registerFileTools } from "./tools.js";

const SPACE = "spc_alpha";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "tp-open-"));
  const folder = join(root, "folder");
  mkdirSync(folder);
  mkdirSync(join(folder, "output"));
  symlinkSync("output", join(folder, "latest"), "dir");
  symlinkSync("gone", join(folder, "dangling"), "dir");
  symlinkSync(root, join(folder, "outside"), "dir");
  writeFileSync(join(folder, "report.pdf"), "%PDF-1.7 fictional");
  const facts = new FakeFacts().person("usr_sam", "member").space(SPACE).member("usr_sam", SPACE, "member");
  const registry = new ToolRegistry(
    new Broker(facts),
    new MemoryAudit(),
    Object.values(fileTools).filter(
      (t): t is typeof fileTools.filesOpen => typeof t === "object" && t !== null && "exposure" in t,
    ),
  );
  const opened: string[] = [];
  registerFileTools(registry, {
    files: new SpaceFiles({
      folder: () => folder,
      mounts: () => [],
      guest: () => undefined,
      linuxUser: () => "m-sam",
    }),
    openLocally: async (p) => {
      opened.push(p);
    },
  });
  const as = (origin: Principal["origin"]): Principal => ({
    caller: "session",
    personId: "usr_sam",
    spaces: "all",
    origin,
  });
  const open = (origin: Principal["origin"], path: string) =>
    registry.call({ principal: as(origin), tool: "files.open", space: SPACE, input: { path } });
  const resolve = (path: string) =>
    registry.call({ principal: as("lan"), tool: "files.resolve", space: SPACE, input: { path } });
  const read = (caller: "session" | "key", path: string) =>
    registry.call({ principal: { ...as("lan"), caller }, tool: "files.read", space: SPACE, input: { path } });
  return { open, opened, folder, resolve, read };
}

describe("files.open", () => {
  it("opens the file on this computer for a person at it, and tells anyone else to download it", async () => {
    const { open, opened, folder } = setup();
    await expect(open("local", "/space/report.pdf")).resolves.toEqual({ opened: true });
    expect(opened).toEqual([join(folder, "report.pdf")]);
    await expect(open("lan", "/space/report.pdf")).resolves.toEqual({ opened: false, reason: "remote" });
    await expect(open("outside", "/space/report.pdf")).resolves.toEqual({ opened: false, reason: "remote" });
    expect(opened).toHaveLength(1);
  });

  it("returns a Files link for folders and folder symlinks with no native open", async () => {
    const { open, opened } = setup();
    await expect(open("local", "/space/output")).resolves.toEqual({
      opened: false,
      reason: "folder",
      link: `/spaces/${SPACE}/files?path=%2Fspace%2Foutput`,
    });
    await expect(open("outside", "/space/latest")).resolves.toMatchObject({ reason: "folder" });
    expect(opened).toEqual([]);
  });

  it("refuses a file the person can't reach, wherever they are", async () => {
    const { open, opened } = setup();
    await expect(open("local", "/space/.system/secret")).rejects.toMatchObject({ code: "forbidden" });
    await expect(open("lan", "/space/missing.pdf")).rejects.toMatchObject({ code: "not_found" });
    expect(opened).toEqual([]);
  });
});

describe("files.resolve", () => {
  it.each([
    ["/space/report.pdf", "file"],
    ["/space/output", "folder"],
    ["/space/latest", "folder"],
  ])("classifies %s as %s and keeps the referenced path", async (path, kind) => {
    await expect(setup().resolve(path)).resolves.toEqual({ kind, path });
  });

  it.each(["/space/output/gone/nested", "/space/output/gone/"])(
    "finds a surviving ancestor for %s",
    async (path) => {
      await expect(setup().resolve(path)).resolves.toMatchObject({
        kind: "missing",
        parent: "/space/output",
      });
    },
  );

  it("treats a broken link as missing and refuses links outside the space folder", async () => {
    const { resolve } = setup();
    await expect(resolve("/space/dangling")).resolves.toMatchObject({ kind: "missing", parent: "/space" });
    await expect(resolve("/space/outside")).rejects.toMatchObject({ code: "forbidden" });
  });

  it("keeps the tool hint out of the error shown to people", async () => {
    const { read } = setup();
    await expect(read("session", "/space/output")).rejects.toMatchObject({
      message: "/space/output is a folder.",
    });
    await expect(read("key", "/space/output")).rejects.toMatchObject({
      message: "/space/output is a folder. Use files.list.",
    });
  });
});
