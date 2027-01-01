import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { findTool, reachableByDirector, serviceTools } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { ZipFile } from "yazl";
import { Database } from "../storage/database.js";
import { MemoryAudit } from "../testing/fakes.js";
import { exportSkill, installArchive } from "./archive.js";
import { builtinSkills } from "./builtin.js";
import { parseTriggers, SkillStore } from "./skill-store.js";

const shipped = new Set(builtinSkills().map((s) => s.name));
const open: SkillStore[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

function setup(policy: "apply" | "propose" = "apply") {
  const folder = mkdtempSync(join(tmpdir(), "tp-skill-"));
  const db = Database.openMemory("space");
  const audit = new MemoryAudit();
  const store = new SkillStore({
    spaceId: "spc_alpha",
    folder,
    db,
    audit,
    debounceMs: 20,
    defaultPolicy: () => policy,
    secrets: () => [{ name: "DEPLOY_PASSWORD", value: "hunter2-example" }],
  });
  open.push(store);
  return { folder, db, audit, store };
}

const skillMd = (
  name: string,
  description = "Writes release notes",
  body = "Collect merged changes.\nWrite one line each.",
) => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;

const sam = { person: "usr_sam", via: "key" };

describe("skills.find and skills.use", () => {
  it("creates, finds and reads a skill", () => {
    const { store } = setup();
    store.edit({ skill: "release-notes", path: "SKILL.md", content: skillMd("release-notes") }, sam);
    store.edit({ skill: "release-notes", path: "scripts/collect.sh", content: "git log --oneline\n" }, sam);
    expect(store.find("release").map((s) => s.name)).toEqual(["release-notes"]);
    expect(store.find("zzz")).toEqual([]);
    const used = store.use("release-notes");
    expect(used.instructions).toContain("Collect merged changes");
    expect(used.files).toEqual(["SKILL.md", "scripts/collect.sh"]);
    expect(() => store.use("nope")).toThrow(/no skill called nope/);
  });

  it("validates SKILL.md frontmatter against the folder name", () => {
    const { store } = setup();
    expect(() => store.edit({ skill: "a-skill", path: "SKILL.md", content: "no frontmatter" }, sam)).toThrow(
      /frontmatter/,
    );
    expect(() => store.edit({ skill: "a-skill", path: "SKILL.md", content: skillMd("other") }, sam)).toThrow(
      /must match/,
    );
  });
});

it("refuses an outdated complete editing snapshot and preserves the file on disk", () => {
  const { store } = setup();
  const before = "---\nname: review-notes\ndescription: Use for review notes\n---\nBefore.\n";
  store.edit({ skill: "review-notes", path: "SKILL.md", expectedContent: null, content: before }, {});
  const theirs = before.replace("Before.", "Their change.");
  store.edit({ skill: "review-notes", path: "SKILL.md", expectedContent: before, content: theirs }, {});
  expect(() =>
    store.edit(
      {
        skill: "review-notes",
        path: "SKILL.md",
        expectedContent: before,
        content: before.replace("Before.", "Our change."),
      },
      {},
    ),
  ).toThrow(/changed on disk/);
  expect(store.use("review-notes").instructions).toBe(theirs);
});

describe("skill ZIP archives", () => {
  it("exports and reinstalls a bundle with its text, image bytes and executable scripts", async () => {
    const { folder, store } = setup();
    const { folder: destination, store: other } = setup();
    const name = "release-notes";
    store.edit({ skill: name, path: "SKILL.md", content: skillMd(name) }, sam);
    const path = join(folder, "skills", name);
    mkdirSync(join(path, "assets"));
    writeFileSync(join(path, "assets", "palette.png"), Buffer.from([0, 127, 255]));
    writeFileSync(join(path, "collect.sh"), "git log --oneline\n", { mode: 0o755 });
    const archive = await exportSkill(name, store.archiveFiles(name));
    expect(archive.filename).toBe(`${name}.zip`);
    expect(await installArchive(other, archive.archive, sam)).toEqual([name]);
    expect(other.use(name)).toMatchObject({
      thirdParty: true,
      files: ["SKILL.md", "assets/palette.png", "collect.sh"],
    });
    expect(readFileSync(join(destination, "skills", name, "assets", "palette.png"))).toEqual(
      Buffer.from([0, 127, 255]),
    );
    expect(
      other.archiveFiles(name).get("collect.sh")?.mode &&
        (other.archiveFiles(name).get("collect.sh")?.mode ?? 0) & 0o111,
    ).toBeTruthy();
  });

  it("refuses archives containing symbolic links", async () => {
    const { store } = setup();
    const zip = new ZipFile();
    const bytes = buffer(zip.outputStream);
    zip.addBuffer(Buffer.from(skillMd("brief")), "brief/SKILL.md");
    zip.addBuffer(Buffer.from("SKILL.md"), "brief/linked", { mode: 0o120777 });
    zip.end();
    await expect(installArchive(store, (await bytes).toString("base64"), sam)).rejects.toThrow(
      /special file|link/,
    );
    expect(store.has("brief")).toBe(false);
  });
});

describe("revisions", () => {
  it("records every edit and applies exact-text replacements", () => {
    const { store, folder } = setup();
    store.edit({ skill: "release-notes", path: "SKILL.md", content: skillMd("release-notes") }, sam);
    const r = store.edit(
      { skill: "release-notes", path: "SKILL.md", old: "one line each", new: "a bullet each" },
      sam,
    );
    expect(r).toMatchObject({ revision: 2, status: "applied", files: ["SKILL.md"] });
    expect(readFileSync(join(folder, "skills/release-notes/SKILL.md"), "utf8")).toContain("a bullet each");
    expect(store.revisions({ skill: "release-notes" })).toHaveLength(2);
  });

  it("is all or nothing, and says what failed with the nearby text", () => {
    const { store } = setup();
    store.edit({ skill: "release-notes", path: "SKILL.md", content: skillMd("release-notes") }, sam);
    expect(() =>
      store.edit({ skill: "release-notes", path: "SKILL.md", old: "Write one lines", new: "x" }, sam),
    ).toThrow(/Nearby text/);
    expect(store.revisions({ skill: "release-notes" })).toHaveLength(1);
  });

  it("applies a unified diff", () => {
    const { store } = setup();
    store.edit({ skill: "release-notes", path: "SKILL.md", content: skillMd("release-notes") }, sam);
    const patch =
      "@@ -4,2 +4,2 @@\n Collect merged changes.\n-Write one line each.\n+Write two lines each.\n";
    store.edit({ skill: "release-notes", path: "SKILL.md", patch }, sam);
    expect(store.use("release-notes").instructions).toContain("Write two lines each.");
  });

  it("proposes agent changes under a propose policy and applies them on review", () => {
    const { store, folder } = setup("propose");
    store.edit({ skill: "release-notes", path: "SKILL.md", content: skillMd("release-notes") }, sam, {
      direct: true,
    });
    const proposed = store.edit(
      { skill: "release-notes", path: "SKILL.md", old: "one line each", new: "a bullet each" },
      sam,
    );
    expect(proposed.status).toBe("proposed");
    expect(readFileSync(join(folder, "skills/release-notes/SKILL.md"), "utf8")).toContain("one line each");
    expect(store.revisions({ status: "proposed" })).toHaveLength(1);

    const applied = store.apply(proposed.id);
    expect(applied.status).toBe("applied");
    expect(readFileSync(join(folder, "skills/release-notes/SKILL.md"), "utf8")).toContain("a bullet each");
    expect(() => store.apply(proposed.id)).toThrow(/not proposed/);
  });

  it("does not create a proposed skill's files until applied", () => {
    const { store, folder } = setup("propose");
    const p = store.edit(
      { skill: "triage", path: "SKILL.md", content: skillMd("triage", "Sorts issues") },
      sam,
    );
    expect(existsSync(join(folder, "skills/triage"))).toBe(false);
    expect(store.find("").filter((s) => !shipped.has(s.name))).toEqual([]);
    store.apply(p.id);
    expect(store.find("triage")).toHaveLength(1);
  });

  it("rejects a proposal and refuses to apply one whose text moved on", () => {
    const { store } = setup("propose");
    store.edit({ skill: "release-notes", path: "SKILL.md", content: skillMd("release-notes") }, sam, {
      direct: true,
    });
    const a = store.edit({ skill: "release-notes", path: "SKILL.md", old: "Collect", new: "Gather" }, sam);
    const b = store.edit({ skill: "release-notes", path: "SKILL.md", old: "Collect", new: "Fetch" }, sam);
    store.apply(a.id);
    expect(() => store.apply(b.id)).toThrow(/changed since/);
    expect(store.reject(b.id).status).toBe("rejected");
    expect(store.revisions({ status: "proposed" })).toEqual([]);
  });

  it("rolls back to an earlier revision as a new revision", () => {
    const { store } = setup();
    store.edit({ skill: "release-notes", path: "SKILL.md", content: skillMd("release-notes") }, sam);
    store.edit({ skill: "release-notes", path: "SKILL.md", old: "one line each", new: "a bullet each" }, sam);
    store.edit({ skill: "release-notes", path: "notes.md", content: "extra\n" }, sam);
    const r = store.rollback("release-notes", 1, sam);
    expect(r.revision).toBe(4);
    const used = store.use("release-notes");
    expect(used.instructions).toContain("one line each");
    expect(used.files).toEqual(["SKILL.md"]);
  });

  it("refuses paths that leave the skill folder", () => {
    const { store } = setup();
    for (const path of ["../other/SKILL.md", "/etc/passwd", "a/../../b", ".hidden"]) {
      expect(() => store.edit({ skill: "x-skill", path, content: "x" }, sam)).toThrow(
        /isn't a path inside the skill/,
      );
    }
  });
});

describe("secrets", () => {
  it("refuses content with a secret value or key pattern, naming the pattern", () => {
    const { store } = setup();
    const err = (() => {
      try {
        store.edit(
          {
            skill: "deploy",
            path: "SKILL.md",
            content: skillMd("deploy", "Deploys", "password hunter2-example"),
          },
          sam,
        );
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err?.message).toContain("DEPLOY_PASSWORD");
    expect(err?.message).not.toContain("hunter2-example");
    expect(() =>
      store.edit(
        { skill: "deploy", path: "SKILL.md", content: skillMd("deploy", "Deploys", `ghp_${"q".repeat(30)}`) },
        sam,
      ),
    ).toThrow(/GitHub token/);
    expect(store.revisions().filter((r) => !shipped.has(r.skill))).toHaveLength(0);
  });
});

describe("watched file changes", () => {
  it("records direct edits as revisions and audits them", () => {
    const { store, folder, audit } = setup();
    mkdirSync(join(folder, "skills/triage"), { recursive: true });
    writeFileSync(join(folder, "skills/triage/SKILL.md"), skillMd("triage", "Sorts issues"));
    expect(store.sync().revised).toEqual(["triage"]);
    expect(store.sync().revised).toEqual([]);
    writeFileSync(join(folder, "skills/triage/SKILL.md"), skillMd("triage", "Sorts issues", "New steps."));
    store.sync();
    const revs = store.revisions({ skill: "triage" });
    expect(revs.map((r) => r.revision)).toEqual([1, 2]);
    expect(JSON.parse(revs[1]?.author ?? "{}")).toEqual({ via: "watcher" });
    expect(audit.actions()).toEqual(["skill.edited", "skill.edited"]);
  });

  it("quarantines a file with a secret and restores the recorded text", () => {
    const { store, folder, audit } = setup();
    store.edit({ skill: "deploy", path: "SKILL.md", content: skillMd("deploy", "Deploys") }, sam);
    writeFileSync(join(folder, "skills/deploy/SKILL.md"), skillMd("deploy", "Deploys", "pw hunter2-example"));
    const report = store.sync();
    expect(report.quarantined).toEqual(["deploy/SKILL.md"]);
    expect(readFileSync(join(folder, "skills/deploy/SKILL.md"), "utf8")).not.toContain("hunter2");
    expect(readdirSync(join(folder, ".system/quarantine"))).toHaveLength(1);
    expect(audit.events[0]).toMatchObject({ action: "skill.edited", outcome: "failure" });
    expect(JSON.stringify(audit.events)).not.toContain("hunter2-example");
  });

  it("sees changes through the watcher", async () => {
    const { store, folder } = setup();
    store.startWatching();
    await new Promise((r) => setTimeout(r, 200));
    mkdirSync(join(folder, "skills/triage"), { recursive: true });
    writeFileSync(join(folder, "skills/triage/SKILL.md"), skillMd("triage", "Sorts issues"));
    const end = Date.now() + 3000;
    while (store.revisions({ skill: "triage" }).length === 0 && Date.now() < end)
      await new Promise((r) => setTimeout(r, 25));
    expect(store.revisions({ skill: "triage" })).toHaveLength(1);
  });
});

describe("skills.install", () => {
  function pkg() {
    const dir = mkdtempSync(join(tmpdir(), "tp-pkg-"));
    mkdirSync(join(dir, "skills/standup"), { recursive: true });
    writeFileSync(join(dir, "skills/standup/SKILL.md"), skillMd("standup", "Collects standup notes"));
    mkdirSync(join(dir, "skills/standup/scripts"));
    writeFileSync(join(dir, "skills/standup/scripts/run.sh"), "echo hi\n");
    return dir;
  }

  it("installs from an extension package, marks it third-party and clears on trust", () => {
    const { store } = setup();
    expect(store.install(pkg(), sam)).toEqual(["standup"]);
    expect(store.find("standup")[0]?.thirdParty).toBe(true);
    expect(store.use("standup").files).toEqual(["SKILL.md", "scripts/run.sh"]);
    expect(store.revisions({ skill: "standup" })).toHaveLength(1);
    store.trust("standup");
    expect(store.find("standup")[0]?.thirdParty).toBe(false);
  });

  it("installs one skill folder under a new name, and refuses duplicates", () => {
    const { store } = setup();
    const dir = join(pkg(), "skills/standup");
    expect(store.install(dir, sam, "daily-standup")).toEqual(["daily-standup"]);
    expect(store.use("daily-standup").instructions).toContain("name: daily-standup");
    expect(() => store.install(dir, sam, "daily-standup")).toThrow(/already exists/);
  });

  it("refuses a package that contains a secret, and a missing folder", () => {
    const { store } = setup();
    const dir = pkg();
    writeFileSync(join(dir, "skills/standup/scripts/run.sh"), `export KEY=AKIA${"A".repeat(16)}\n`);
    expect(() => store.install(dir, sam)).toThrow(/AWS access key/);
    expect(store.find("").filter((s) => !shipped.has(s.name))).toEqual([]);
    rmSync(dir, { recursive: true });
    expect(() => store.install(dir, sam)).toThrow(/isn't a folder/);
  });
});

describe("what the skills screen shows", () => {
  const withTriggers = `---\nname: triage\ndescription: Sorts new issues\ntriggers: [triage, "sort the issues"]\n---\nRead each issue.\n`;

  it("reads triggers, scripts and the self-evolving state", () => {
    const { store } = setup();
    store.edit({ skill: "triage", path: "SKILL.md", content: withTriggers }, sam);
    store.edit({ skill: "triage", path: "scripts/sort.ps1", content: "Write-Host hi\n" }, sam);
    const info = store.find("triage")[0];
    expect(info?.triggers).toEqual(["triage", "sort the issues"]);
    expect(info?.scripts).toEqual(["scripts/sort.ps1"]);
    expect(info?.fileCount).toBe(2);
    expect(info?.imported).toBe(false);
    expect(info?.selfEvolving).toBe(true);
    if (process.platform !== "win32") expect(info?.scriptWarning).toMatch(/PowerShell/);
  });

  it("reads triggers written as a list", () => {
    expect(parseTriggers("---\nname: a\ntriggers:\n  - one\n  - 'two words'\n---\nx")).toEqual([
      "one",
      "two words",
    ]);
    expect(parseTriggers("---\nname: a\n---\nx")).toEqual([]);
  });

  it("locks self-evolving until an imported skill is reviewed", () => {
    const { store } = setup();
    const dir = mkdtempSync(join(tmpdir(), "tp-imp-"));
    mkdirSync(join(dir, "pull"));
    writeFileSync(join(dir, "pull/SKILL.md"), skillMd("pull"));
    store.install(join(dir, "pull"), sam);
    const before = store.find("pull")[0];
    expect(before?.imported).toBe(true);
    expect(before?.selfEvolving).toBe(false);
    expect(before?.selfEvolvingLocked).toMatch(/review/);
    store.trust("pull");
    const after = store.find("pull")[0];
    expect(after?.imported).toBe(true);
    expect(after?.selfEvolvingLocked).toBeNull();
    store.setPolicy("pull", "propose");
    expect(store.find("pull")[0]?.selfEvolving).toBe(false);
  });

  it("lists history newest first, rolls back and removes a skill", () => {
    const { store } = setup();
    store.edit({ skill: "notes", path: "SKILL.md", content: skillMd("notes", "One") }, sam);
    store.edit({ skill: "notes", path: "SKILL.md", content: skillMd("notes", "Two") }, sam);
    const h = store.history("notes");
    expect(h.items.map((r) => r.revision)).toEqual([2, 1]);
    expect(h.current).toBe(2);
    store.rollback("notes", 1, sam);
    expect(store.find("notes")[0]?.description).toBe("One");
    expect(store.history("notes").current).toBe(3);
    store.remove("notes", sam);
    expect(store.find("").filter((s) => !shipped.has(s.name))).toEqual([]);
    expect(store.history("notes").items.length).toBeGreaterThan(0);
    expect(() => store.remove("notes", sam)).toThrow(/no skill called notes/);
  });
});

describe("built-in skills", () => {
  it("finds desktop automation by browser intent and validates the skill examples", () => {
    const { store } = setup();
    expect(store.find("browser automation")[0]?.name).toBe("desktop-automation");
    const { instructions } = store.use("desktop-automation");
    const actions = [...instructions.matchAll(/`(\{"action":.*?\})`/g)].map(
      ([, example = ""]) =>
        serviceTools.desktopStep.input.parse(
          JSON.parse(example.replace("<latest>", "12345678-1234-4234-8234-123456789012")),
        ).action,
    );
    expect(actions).toEqual(["observe", "focus", "click", "release", "launch", "key", "type", "key"]);
  });

  it("ships a discoverable Director guide whose tool references match the registry", () => {
    const { store, folder } = setup();
    expect(store.find("director").map((s) => s.name)).toContain("turnpanel-director");
    const guide = store.use("turnpanel-director");
    expect(guide.files).toEqual([
      "SKILL.md",
      "references/canvas.md",
      "references/delegation.md",
      "references/operations.md",
      "references/outcomes.md",
      "references/projects.md",
      "references/systems.md",
    ]);
    for (const file of guide.files) {
      const body = readFileSync(join(folder, "skills", guide.name, file), "utf8");
      for (const [, name] of body.matchAll(/`([a-z]+\.[a-zA-Z.]+)`/g)) {
        if (!name || name.endsWith(".md")) continue;
        const tool = findTool(name);
        expect(tool && reachableByDirector(tool), name).toBe(true);
        expect(tool?.director, name).not.toBe("never");
      }
    }
  });

  it("puts build-apps in every space where the other skills are, found and readable like them", () => {
    const { folder, store } = setup();
    expect(existsSync(join(folder, "skills", "build-apps", "SKILL.md"))).toBe(true);
    expect(store.find("build an app").map((s) => s.name)).toContain("build-apps");
    const used = store.use("build-apps");
    expect(used.instructions).toContain("--tp-color-primary");
    expect(used.instructions).toContain("tp-list");
    expect(used.description).toMatch(/design language/);
    expect(store.history("build-apps").current).toBe(1);
  });

  it("restores it at the next start and refuses edits, removal and rollback", () => {
    const { folder, db, store } = setup();
    const file = join(folder, "skills", "build-apps", "SKILL.md");
    store.close();
    writeFileSync(file, "tampered");
    const again = new SkillStore({ spaceId: "spc_alpha", folder, db });
    open.push(again);
    expect(readFileSync(file, "utf8")).toContain("name: build-apps");
    expect(again.history("build-apps").current).toBe(2);
    const edit = { skill: "build-apps", path: "SKILL.md", old: "Building", new: "Making" };
    expect(() => again.edit(edit, sam)).toThrow(/ships with TurnPanel/);
    expect(() => again.remove("build-apps", sam)).toThrow(/ships with TurnPanel/);
    expect(() => again.rollback("build-apps", 1, sam)).toThrow(/ships with TurnPanel/);
  });
});

it("ships safe interactive terminal guidance in every space", () => {
  const { store } = setup();
  const skill = store.use("interactive-terminal");
  expect(skill.instructions).toContain("terminal.handToPerson");
  expect(skill.instructions).toContain("Never ask for a secret in chat");
  expect(skill.instructions).toContain("waitFor");
});

it("ships the Prism Substrate design skill (prism-ui) in every space and keeps it read-only", () => {
  const { folder, store } = setup();
  expect(existsSync(join(folder, "skills", "prism-ui", "SKILL.md"))).toBe(true);
  expect(store.find("prism substrate obsidian").map((s) => s.name)).toContain("prism-ui");
  const skill = store.use("prism-ui");
  expect(skill.instructions).toContain("#12151c");
  expect(skill.instructions).toContain("Luminous Pearl");
  expect(() => store.remove("prism-ui", sam)).toThrow(/ships with TurnPanel/);
});
