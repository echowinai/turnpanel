import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LINK_SKILLS_SCRIPT, linkSkillsOnDisk, type SkillsLink, skillsMovedNotice } from "./skills-link.js";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function folders() {
  const root = mkdtempSync(join(tmpdir(), "tp-skills-link-"));
  roots.push(root);
  const space = join(root, "space", "skills");
  const home = join(root, "home");
  mkdirSync(space, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { space, home };
}

function skill(
  dir: string,
  name: string,
  text = `---\nname: ${name}\ndescription: ${name}.\n---\nDo ${name}.\n`,
) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), text);
}

const ways: [string, (opts: SkillsLink) => Promise<string[]>][] = [["Node's file system", linkSkillsOnDisk]];
if (process.platform !== "win32") {
  ways.push([
    "the shell script a space VM runs",
    async (opts) =>
      execFileSync("/bin/sh", ["-c", LINK_SKILLS_SCRIPT, "sh", opts.target, opts.link], {
        encoding: "utf8",
      })
        .split("\n")
        .filter(Boolean),
  ]);
}

describe.each(ways)("linking a harness's skills folder with %s", (_, link) => {
  it("makes a missing folder a link, so skills written through it land in the space's skills", async () => {
    const { space, home } = folders();
    skill(space, "build-apps");
    const at = join(home, ".claude", "skills");
    expect(await link({ user: "m-sam", target: space, link: at })).toEqual([]);
    expect(lstatSync(at).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(at, "build-apps", "SKILL.md"), "utf8")).toContain("Do build-apps.");
    skill(at, "new-one");
    expect(existsSync(join(space, "new-one", "SKILL.md"))).toBe(true);
    // Again: nothing changes.
    expect(await link({ user: "m-sam", target: space, link: at })).toEqual([]);
    expect(lstatSync(at).isSymbolicLink()).toBe(true);
  });

  it("preserves native skills beside the link without bypassing sync checks", async () => {
    const { space, home } = folders();
    skill(space, "taken", "space version");
    const at = join(home, ".claude", "skills");
    skill(at, "release-notes");
    skill(at, "taken", "harness version");
    mkdirSync(join(at, "not-a-skill"));
    const moved = await link({ user: "m-sam", target: space, link: at });
    expect(moved).toEqual([]);
    expect(existsSync(join(space, "release-notes", "SKILL.md"))).toBe(false);
    expect(readFileSync(join(space, "taken", "SKILL.md"), "utf8")).toBe("space version");
    expect(lstatSync(at).isSymbolicLink()).toBe(true);
    const kept = readdirSync(join(home, ".claude")).find((n) => n.startsWith("skills.old-"));
    expect(kept).toBeDefined();
    expect(existsSync(join(home, ".claude", kept as string, "release-notes", "SKILL.md"))).toBe(true);
    expect(readFileSync(join(home, ".claude", kept as string, "taken", "SKILL.md"), "utf8")).toBe(
      "harness version",
    );
  });

  it("links beside native skills without importing them outside sync", async () => {
    const { space, home } = folders();
    const codex = join(home, ".codex", "skills");
    skill(join(codex, ".system"), "skill-creator");
    skill(codex, "pdf-tables");
    const at = join(codex, "space");
    expect(await link({ user: "m-sam", target: space, link: at })).toEqual([]);
    expect(lstatSync(at).isSymbolicLink()).toBe(true);
    expect(existsSync(join(codex, ".system", "skill-creator", "SKILL.md"))).toBe(true);
    expect(existsSync(join(space, "skill-creator"))).toBe(false);
    expect(existsSync(join(space, "pdf-tables", "SKILL.md"))).toBe(false);
    expect(existsSync(join(codex, "pdf-tables", "SKILL.md"))).toBe(true);
    // The link itself is never moved into the space on the next start.
    expect(await link({ user: "m-sam", target: space, link: at })).toEqual([]);
    expect(existsSync(join(space, "space"))).toBe(false);
  });
});

describe("the notice for moved skills", () => {
  it("names them, and is nothing when none moved", () => {
    expect(skillsMovedNotice("Codex", "~/.codex/skills", [])).toBeUndefined();
    expect(skillsMovedNotice("Codex", "~/.codex/skills", ["a", "b"])?.text).toBe(
      "Codex had saved the skills a, b in ~/.codex/skills. They are now in the space's skills, where every job and harness can use them.",
    );
  });
});
