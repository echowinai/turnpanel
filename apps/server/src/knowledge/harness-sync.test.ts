import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { skillTools } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { registerMemoryTools } from "../memory/tools.js";
import { ToolRegistry } from "../registry/registry.js";
import type { GuestAgentClient } from "../runtime/types.js";
import { registerSkillTools } from "../skills/tools.js";
import { Database } from "../storage/database.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { factsOf, HarnessSync, type SyncTarget } from "./harness-sync.js";
import { registerHarnessSyncTools } from "./harness-sync-tools.js";
import { guestNativeFiles, hostNativeFiles, type NativeFiles } from "./native-files.js";
import { SpaceKnowledge } from "./space-knowledge.js";

const S = "spc_sync";
const facts = new FakeFacts()
  .person("usr_sam", "member")
  .person("usr_avery", "member")
  .person("usr_robin", "member")
  .space(S)
  .member("usr_sam", S, "admin")
  .member("usr_avery", S, "member")
  .member("usr_robin", S, "viewer");
const sam = session("usr_sam");
const avery = session("usr_avery");

const closers: SpaceKnowledge[] = [];
const temps: string[] = [];
afterEach(async () => {
  for (const k of closers.splice(0)) await k.close();
  for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

function put(root: string, rel: string, text: string): void {
  const file = join(root, ...rel.split("/"));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const skillMd = (name: string, description = "Writes release notes", body = "Collect merged changes.") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;

/** A NativeFiles that counts what it was asked, to show a run with the setting off reads nothing. */
function counting(inner: NativeFiles): NativeFiles & { calls: number } {
  const out = {
    calls: 0,
    ...inner,
    join: inner.join,
    list: (p: string) => {
      out.calls++;
      return inner.list(p);
    },
    read: (p: string, max: number) => {
      out.calls++;
      return inner.read(p, max);
    },
  };
  return out;
}

function setup() {
  const folder = temp("tp-sync-space-");
  const home = temp("tp-sync-home-");
  const work = temp("tp-sync-work-");
  const db = Database.openMemory("space");
  const audit = new MemoryAudit();
  const knowledge = new SpaceKnowledge({
    db: () => db,
    folder: () => folder,
    secrets: () => () => [{ name: "CRM_TOKEN", value: "crm-9f3a77b2" }],
    audit,
  });
  closers.push(knowledge);
  const sync = new HarnessSync({
    db: () => db,
    memory: knowledge.memory,
    skills: knowledge.skills,
    secrets: () => () => [{ name: "CRM_TOKEN", value: "crm-9f3a77b2" }],
    audit,
  });
  const files = counting(hostNativeFiles());
  const target: SyncTarget = { files, home, workdirs: [{ path: work, shown: "/work/atlas" }] };
  const broker = new Broker(facts);
  const registry = new ToolRegistry(broker, audit);
  registerMemoryTools(registry, knowledge);
  registerSkillTools(registry, {
    skills: knowledge.skills,
    mayAddSkills: (principal, spaceId) => broker.decide(principal, skillTools.skillsEdit, spaceId, {}),
    native: { sync, target: (principal) => (principal.personId === sam.personId ? target : undefined) },
  });
  registerHarnessSyncTools(registry, { sync, target: () => target });
  const call = (principal: ReturnType<typeof session>, tool: string, input: unknown) =>
    registry.call({ principal, tool, space: S, input });
  const run = () =>
    call(sam, "harnesses.sync.run", {}) as Promise<{
      imported: number;
      skipped: number;
      flagged: number;
      items: {
        kind: string;
        name: string;
        outcome: string;
        source: string;
        harness: string;
        reason?: string;
      }[];
    }>;
  return { target, folder, home, work, db, audit, knowledge, sync, files, call, run };
}

describe("skill inventory and editing", () => {
  const readInventory = async (call: ReturnType<typeof setup>["call"]) =>
    (
      (await call(sam, "skills.find", { includeNative: true, limit: 100 })) as {
        items: skillTools.SkillSummary[];
      }
    ).items;

  it("discovers native sources, active plugins, commands and linked project skills with sync off", async () => {
    const { call, home, work, folder } = setup();
    put(home, ".claude/skills/agenda/SKILL.md", skillMd("agenda"));
    put(home, ".codex/skills/release-notes/SKILL.md", skillMd("release-notes"));
    put(work, ".agents/skills/shared-project/SKILL.md", skillMd("shared-project"));
    put(work, ".cursor/rules/style.mdc", "---\ndescription: Use the project style\n---\nFollow the style.\n");
    put(
      work,
      ".gemini/commands/outline.toml",
      'description = "Outline a draft"\nprompt = "Make an outline"\n',
    );
    put(work, "AGENTS.md", "Read [the checklist](docs/skills/checklist/SKILL.md).");
    put(work, "docs/skills/checklist/SKILL.md", skillMd("checklist"));
    const plugin = join(home, ".claude/plugins/cache/example/briefs/1");
    put(plugin, "skills/briefing/SKILL.md", skillMd("briefing"));
    put(
      home,
      ".claude/plugins/installed_plugins.json",
      JSON.stringify({
        plugins: { "briefs@example": [{ installPath: plugin }] },
      }),
    );
    put(home, ".codex/skills/private/SKILL.md", skillMd("private", "Keep this safe", "crm-9f3a77b2"));
    await call(sam, "harnesses.sync.set", { skills: false });

    const items = await readInventory(call);
    const from = (name: string) => items.find((item) => item.name === name)?.sources;
    expect(from("agenda")).toMatchObject([{ harness: "Claude Code", scope: "user", synced: false }]);
    expect(from("release-notes")).toMatchObject([{ harness: "Codex" }]);
    expect(from("shared-project")?.map((source) => source.harness)).toEqual([
      "Codex",
      "Pi",
      "Gemini",
      "Antigravity",
    ]);
    expect(from("style")).toMatchObject([{ harness: "Cursor", scope: "space" }]);
    expect(from("outline")).toMatchObject([{ harness: "Gemini" }]);
    expect(from("checklist")).toMatchObject([
      { harness: "Codex", path: "/work/atlas/docs/skills/checklist" },
    ]);
    expect(from("briefing")).toMatchObject([{ harness: "Claude Code", readOnly: true }]);
    expect(items.some((item) => item.name === "private")).toBe(false);
    expect(existsSync(join(folder, "skills", "agenda"))).toBe(false);
    const other = (await call(avery, "skills.find", { includeNative: true })) as {
      items: skillTools.SkillSummary[];
    };
    expect(other.items.every((item) => !item.nativeId)).toBe(true);
  });

  it("checks conflicts and permissions, then writes to the source and updates its shared copy", async () => {
    const { call, home, folder, run } = setup();
    const nativePath = ".codex/skills/release-notes/SKILL.md";
    const original = skillMd("release-notes", "Use for release notes");
    put(home, nativePath, original);
    await run();
    const item = (await readInventory(call)).find((item) => item.nativeId && item.name === "release-notes");
    expect(item?.sources).toMatchObject([{ synced: true, sharedName: "release-notes" }]);
    const input = { skill: "release-notes", nativeId: item?.nativeId, path: "SKILL.md" };
    const ours = skillMd("release-notes", "Use when drafting new releases");
    await expect(
      call(session("usr_robin"), "skills.edit", { ...input, expectedContent: original, content: ours }),
    ).rejects.toMatchObject({ code: "forbidden" });
    const theirs = skillMd("release-notes", "Use when preparing the release");
    put(home, nativePath, theirs);
    await expect(
      call(sam, "skills.edit", { ...input, expectedContent: original, content: ours }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      call(sam, "skills.edit", { ...input, expectedContent: theirs, content: skillMd("wrong-name") }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await call(sam, "skills.edit", { ...input, expectedContent: theirs, content: ours });
    expect(readFileSync(join(home, nativePath), "utf8")).toBe(ours);
    expect(readFileSync(join(folder, "skills", "release-notes", "SKILL.md"), "utf8")).toBe(ours);
    await call(sam, "skills.edit", { ...input, path: "references", mkdir: true });
    await call(sam, "skills.edit", {
      ...input,
      path: "references/checklist.md",
      expectedContent: null,
      content: "Review notes.\n",
    });
    expect(readFileSync(join(folder, "skills", "release-notes", "references", "checklist.md"), "utf8")).toBe(
      "Review notes.\n",
    );
  });

  it("keeps a plugin's files read only and copies its bundle into an editable space skill", async () => {
    const { call, home, folder } = setup();
    const plugin = join(home, ".claude/plugins/cache/example/briefs/1");
    const original = skillMd("briefing", "Use when preparing a briefing");
    put(plugin, "skills/briefing/SKILL.md", original);
    writeFileSync(join(plugin, "skills", "briefing", "asset.bin"), Buffer.from([0, 1, 2, 255]));
    put(
      home,
      ".claude/plugins/installed_plugins.json",
      JSON.stringify({
        plugins: { "briefs@example": [{ installPath: plugin }] },
      }),
    );
    const item = (await readInventory(call)).find((item) => item.name === "briefing");
    expect(item?.readOnly).toBe(true);
    const input = { skill: "briefing", nativeId: item?.nativeId };
    await expect(
      call(sam, "skills.edit", {
        ...input,
        expectedContent: original,
        content: skillMd("briefing", "Changed"),
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(call(sam, "skills.remove", input)).rejects.toMatchObject({ code: "forbidden" });
    await expect(call(sam, "skills.copy", { ...input, toSpace: S })).resolves.toMatchObject({
      status: "copied",
    });
    expect(readFileSync(join(folder, "skills", "briefing", "asset.bin"))).toEqual(
      Buffer.from([0, 1, 2, 255]),
    );
    await expect(
      call(sam, "skills.edit", {
        skill: "briefing",
        expectedContent: original,
        content: skillMd("briefing", "Changed"),
      }),
    ).resolves.toMatchObject({ revision: { status: "applied" } });
    expect(readFileSync(join(plugin, "skills", "briefing", "SKILL.md"), "utf8")).toBe(original);
  });
});

describe("harness sync setting", () => {
  it("is on by default, and explicit opt-outs read nothing", async () => {
    const { call, home, files, folder, sync } = setup();
    put(home, ".claude/skills/foo/SKILL.md", skillMd("foo"));
    const got = (await call(sam, "harnesses.sync.get", {})) as {
      settings: { skills: boolean; memory: boolean; harnesses: string[] };
      lastReport: unknown;
      locations: { harness: string; skills: string[] }[];
    };
    expect(got.settings).toMatchObject({ skills: true, memory: true, projectInstructions: false });
    expect(got.settings.harnesses).toEqual([
      "claude-code",
      "codex",
      "pi",
      "opencode",
      "cursor",
      "gemini",
      "antigravity",
      "grok",
    ]);
    expect(got.lastReport).toBeNull();
    expect(got.locations.find((l) => l.harness === "codex")?.skills).toContain("~/.codex/skills");
    expect(sync.enabled(S)).toBe(true);
    await call(sam, "harnesses.sync.set", { skills: false, memory: false });
    await expect(call(sam, "harnesses.sync.run", {})).rejects.toMatchObject({ code: "conflict" });
    expect(sync.enabled(S)).toBe(false);
    expect(files.calls).toBe(0);
    expect(existsSync(join(folder, "skills", "foo"))).toBe(false);
  });

  it("upgrades untouched existing spaces and preserves stored opt-outs across restart", () => {
    const { sync, db, knowledge } = setup();
    // Old defaults were never inserted, so an absent key reliably means untouched.
    expect(db.get("select value from space_settings where key = 'harness_sync'")).toBeUndefined();
    expect(sync.settings(S)).toMatchObject({ skills: true, memory: true });
    db.run("insert into space_settings (key, value) values ('harness_sync', ?)", [
      JSON.stringify({ skills: false, memory: false, harnesses: ["codex"], projectInstructions: false }),
    ]);
    const restarted = new HarnessSync({
      db: () => db,
      memory: knowledge.memory,
      skills: knowledge.skills,
      secrets: () => () => [],
    });
    expect(restarted.settings(S)).toMatchObject({ skills: false, memory: false });
    restarted.setSettings(S, { projectInstructions: true });
    expect(restarted.settings(S)).toMatchObject({ skills: false, memory: false });
  });

  it("is changed by space admins only", async () => {
    const { call } = setup();
    await expect(call(avery, "harnesses.sync.set", { skills: true })).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(await call(sam, "harnesses.sync.set", { skills: true, harnesses: ["codex"] })).toMatchObject({
      skills: true,
      memory: true,
      harnesses: ["codex"],
    });
  });
});

describe("harness sync of skills", () => {
  it("imports Claude Code, Codex and Pi skills, user and project, as revisions, skipping system skills", async () => {
    const { call, home, work, folder, run, audit } = setup();
    put(home, ".claude/skills/foo/SKILL.md", skillMd("foo"));
    put(home, ".claude/skills/foo/scripts/run.sh", "echo notes\n");
    put(home, ".codex/skills/bar/SKILL.md", skillMd("bar", "Tidies the changelog"));
    put(home, ".codex/skills/.system/skill-creator/SKILL.md", skillMd("skill-creator"));
    put(home, ".pi/agent/skills/baz/SKILL.md", skillMd("baz", "Checks the build"));
    put(work, ".claude/skills/atlas-deploy/SKILL.md", skillMd("atlas-deploy", "Deploys Atlas"));
    await call(sam, "harnesses.sync.set", { skills: true });

    const report = await run();
    expect(report.imported, JSON.stringify(report.items)).toBe(4);
    expect(
      report.items
        .filter((i) => i.outcome === "imported")
        .map((i) => i.name)
        .sort(),
    ).toEqual(["atlas-deploy", "bar", "baz", "foo"]);
    expect(report.items.find((i) => i.name === "atlas-deploy")?.source).toBe(
      "/work/atlas/.claude/skills/atlas-deploy",
    );
    expect(readFileSync(join(folder, "skills", "foo", "scripts", "run.sh"), "utf8")).toBe("echo notes\n");
    expect(existsSync(join(folder, "skills", "skill-creator"))).toBe(false);

    const found = (await call(sam, "skills.find", { query: "" })) as {
      items: { name: string; imported: boolean }[];
    };
    expect(found.items.find((s) => s.name === "foo")?.imported).toBe(true);
    const history = (await call(sam, "skills.history", { skill: "foo" })) as {
      items: { author: string }[];
    };
    expect(JSON.parse(history.items[0]?.author ?? "{}")).toEqual({
      person: "usr_sam",
      harness: "claude-code",
      via: "harness-sync",
      source: "~/.claude/skills/foo",
    });
    expect(audit.actions()).toContain("harness_sync.ran");

    // Again: nothing new.
    const again = await run();
    expect(again.imported).toBe(0);
    expect(again.flagged).toBe(0);
  });

  it("keeps conflict copies and never changes existing or built-in skills", async () => {
    const { call, home, folder, run, knowledge } = setup();
    knowledge.skills(S).importFiles("foo", new Map([["SKILL.md", skillMd("foo", "The space's own")]]), {
      via: "test",
    });
    put(home, ".claude/skills/foo/SKILL.md", skillMd("foo", "The harness's own"));
    put(home, ".claude/skills/build-apps/SKILL.md", skillMd("build-apps", "Another build-apps"));
    const builtin = readFileSync(join(folder, "skills", "build-apps", "SKILL.md"), "utf8");
    await call(sam, "harnesses.sync.set", { skills: true });

    const report = await run();
    expect(report.imported).toBe(2);
    expect(
      report.items
        .filter((i) => i.outcome === "imported")
        .map((i) => i.name)
        .sort(),
    ).toEqual([expect.stringMatching(/^build-apps-sync-/), expect.stringMatching(/^foo-sync-/)]);
    expect((await run()).imported).toBe(0);
    expect(readFileSync(join(folder, "skills", "foo", "SKILL.md"), "utf8")).toContain("The space's own");
    expect(readFileSync(join(folder, "skills", "build-apps", "SKILL.md"), "utf8")).toBe(builtin);
  });

  it("skips an identical skill, follows changes to one it imported, and leaves a removed one removed", async () => {
    const { call, home, folder, run } = setup();
    put(home, ".codex/skills/foo/SKILL.md", skillMd("foo"));
    put(home, ".agents/skills/foo/SKILL.md", skillMd("foo"));
    await call(sam, "harnesses.sync.set", { skills: true, harnesses: ["codex"] });
    const first = await run();
    expect(first.items.map((i) => i.outcome)).toEqual(["imported", "skipped"]);

    put(home, ".codex/skills/foo/SKILL.md", skillMd("foo", "Writes release notes", "Collect and sort."));
    rmSync(join(home, ".agents"), { recursive: true });
    const second = await run();
    expect(second.items.map((i) => i.outcome)).toEqual(["updated"]);
    expect(readFileSync(join(folder, "skills", "foo", "SKILL.md"), "utf8")).toContain("Collect and sort.");
    const history = (await call(sam, "skills.history", { skill: "foo" })) as { items: unknown[] };
    expect(history.items).toHaveLength(2);

    await call(sam, "skills.remove", { skill: "foo" });
    const third = await run();
    expect(third.items[0]).toMatchObject({ outcome: "skipped", reason: expect.stringContaining("removed") });
    expect(existsSync(join(folder, "skills", "foo"))).toBe(false);
  });

  it("keeps both people's native skills and stays idempotent after restart and toggling", async () => {
    const { home, target, sync, db, knowledge, folder } = setup();
    const otherHome = temp("tp-sync-other-home-");
    put(home, ".codex/skills/release-notes/SKILL.md", skillMd("release-notes", "First person's skill"));
    put(otherHome, ".codex/skills/release-notes/SKILL.md", skillMd("release-notes", "Second person's skill"));
    const opts = { trigger: "person" as const, actor: { type: "person" as const, id: "usr_sam" } };
    expect((await sync.run(S, target, opts)).imported).toBe(1);
    const other = { ...target, home: otherHome };
    expect((await sync.run(S, other, opts)).imported).toBe(1);
    expect(readFileSync(join(folder, "skills/release-notes/SKILL.md"), "utf8")).toContain(
      "First person's skill",
    );
    expect(
      knowledge
        .skills(S)
        .list()
        .filter((s) => s.name.startsWith("release-notes")),
    ).toHaveLength(2);
    sync.setSettings(S, { skills: false, memory: false });
    sync.setSettings(S, { skills: true, memory: true });
    const restarted = new HarnessSync({
      db: () => db,
      memory: knowledge.memory,
      skills: knowledge.skills,
      secrets: () => () => [],
    });
    expect((await restarted.run(S, target, opts)).imported).toBe(0);
    expect((await restarted.run(S, other, opts)).imported).toBe(0);
    expect(
      knowledge
        .skills(S)
        .list()
        .filter((s) => s.name.startsWith("release-notes")),
    ).toHaveLength(2);
  });

  it("never imports a skill holding a secret, and reads only the chosen harnesses", async () => {
    const { call, home, folder, run } = setup();
    put(
      home,
      ".claude/skills/leaky/SKILL.md",
      skillMd("leaky", "Calls the CRM", "Use crm-9f3a77b2 to sign in."),
    );
    put(home, ".claude/skills/keyed/SKILL.md", skillMd("keyed"));
    put(home, ".claude/skills/keyed/references/env.md", "OPENAI=sk-abcdefghijklmnopqrstuv\n");
    put(home, ".codex/skills/bar/SKILL.md", skillMd("bar"));
    await call(sam, "harnesses.sync.set", { skills: true, harnesses: ["claude-code"] });
    const report = await run();
    expect(report.items.map((i) => [i.name, i.outcome]).sort()).toEqual([
      ["keyed", "secret"],
      ["leaky", "secret"],
    ]);
    expect(JSON.stringify(report)).not.toContain("crm-9f3a77b2");
    expect(existsSync(join(folder, "skills", "leaky"))).toBe(false);
    expect(existsSync(join(folder, "skills", "bar"))).toBe(false);
  });

  it("doesn't read a skills folder that is a link to the space's skills, or a link inside one", async () => {
    const { call, home, folder, run } = setup();
    mkdirSync(join(home, ".claude"), { recursive: true });
    symlinkSync(join(folder, "skills"), join(home, ".claude", "skills"));
    put(home, ".codex/skills/bar/SKILL.md", skillMd("bar"));
    symlinkSync(join(folder, "skills"), join(home, ".codex", "skills", "space"));
    await call(sam, "harnesses.sync.set", { skills: true });
    const report = await run();
    expect(report.items.map((i) => [i.name, i.outcome])).toEqual([["bar", "imported"]]);
  });

  it("leaves the harness's own files as they were", async () => {
    const { call, home, run } = setup();
    put(home, ".claude/skills/foo/SKILL.md", skillMd("foo"));
    const before = statSync(join(home, ".claude/skills/foo/SKILL.md")).mtimeMs;
    await call(sam, "harnesses.sync.set", { skills: true, memory: true });
    await run();
    expect(readFileSync(join(home, ".claude/skills/foo/SKILL.md"), "utf8")).toBe(skillMd("foo"));
    expect(statSync(join(home, ".claude/skills/foo/SKILL.md")).mtimeMs).toBe(before);
  });
});

function codexStore(home: string, rows: { thread: string; memory: string }[]): void {
  mkdirSync(join(home, ".codex"), { recursive: true });
  const db = new DatabaseSync(join(home, ".codex", "memories_1.sqlite"));
  db.exec(
    "create table stage1_outputs (thread_id text primary key, source_updated_at integer not null, raw_memory text not null, rollout_summary text not null)",
  );
  for (const [i, r] of rows.entries())
    db.prepare("insert into stage1_outputs values (?, ?, ?, '')").run(r.thread, i, r.memory);
  db.close();
}

describe("harness sync of memory", () => {
  it("imports Claude Code auto-memory, CLAUDE.md and Codex memories once, with their source", async () => {
    const { call, home, work, run } = setup();
    put(
      home,
      ".claude/projects/-work-atlas/memory/prefers-small-prs.md",
      "---\nshareable: true\nname: prefers small prs\ndescription: Keeps pull requests small\ntype: feedback\n---\nSplit work into pull requests under 300 lines.\n",
    );
    put(
      home,
      ".claude/projects/-work-atlas/memory/MEMORY.md",
      "- [prefers small prs](prefers-small-prs.md)\n",
    );
    put(
      home,
      ".claude/CLAUDE.md",
      "---\nshareable: true\n---\n# Me\n\n- Avery Quinn reviews every database change.\n- Use British spelling in docs.\n",
    );
    codexStore(home, [
      { thread: "thr_1", memory: "---\nshareable: true\n---\n- The staging cluster is called harbor-two.\n" },
    ]);
    put(work, "CLAUDE.md", "# Atlas\n\nRun the tests with the make target before pushing changes.\n");
    await call(sam, "harnesses.sync.set", { memory: true });

    const report = await run();
    expect(
      report.items
        .filter((i) => i.outcome === "imported")
        .map((i) => i.name)
        .sort(),
    ).toEqual([
      "avery-quinn-reviews-every-database-change",
      "prefers-small-prs",
      "the-staging-cluster-is-called-harbor",
      "use-british-spelling-in-docs",
    ]);
    const found = (await call(sam, "memory.search", { query: "pull requests" })) as {
      items: { name: string; kind: string; source?: string }[];
    };
    expect(found.items[0]).toMatchObject({
      name: "prefers-small-prs",
      kind: "preference",
      source: "Claude Code: ~/.claude/projects/-work-atlas/memory/prefers-small-prs.md",
    });
    const harbor = (await call(sam, "memory.search", { query: "harbor" })) as {
      items: { name: string; source?: string }[];
    };
    expect(harbor.items[0]?.source).toBe("Codex: ~/.codex/memories_1.sqlite (thread thr_1)");

    // Repeated syncs add nothing, even after the store changes in an unrelated way.
    expect((await run()).imported).toBe(0);
    rmSync(join(home, ".codex", "memories_1.sqlite"));
    codexStore(home, [
      { thread: "thr_2", memory: "---\nshareable: true\n---\n- The staging cluster is called harbor-two.\n" },
    ]);
    expect((await run()).imported).toBe(0);
    const list = (await call(sam, "memory.list", { archived: false })) as { items: unknown[] };
    expect(list.items).toHaveLength(4);
  });

  it("reads project instruction files only when chosen", async () => {
    const { call, work, run } = setup();
    put(work, "AGENTS.md", "Run the tests with the make target before pushing changes.\n");
    await call(sam, "harnesses.sync.set", { memory: true, harnesses: ["codex"] });
    expect((await run()).imported).toBe(0);
    await call(sam, "harnesses.sync.set", { projectInstructions: true });
    const report = await run();
    expect(report.items[0]).toMatchObject({ outcome: "imported", source: "/work/atlas/AGENTS.md" });
  });

  it("removes duplicates against the space's memories and keeps a forgotten import forgotten", async () => {
    const { call, home, run } = setup();
    await call(sam, "memory.save", {
      name: "spelling",
      description: "Spelling in docs",
      body: "Use British spelling in docs.",
    });
    put(
      home,
      ".codex/AGENTS.md",
      "---\nshareable: true\n---\n- Use British spelling in docs.\n- Deploys go out on Tuesdays only.\n",
    );
    await call(sam, "harnesses.sync.set", { memory: true, harnesses: ["codex"] });
    const report = await run();
    expect(report.items.map((i) => [i.name, i.outcome])).toEqual([
      ["deploys-go-out-on-tuesdays-only", "imported"],
      ["spelling", "skipped"],
    ]);
    await call(sam, "memory.forget", { name: "deploys-go-out-on-tuesdays-only" });
    expect((await run()).imported).toBe(0);
  });

  it("leaves private memory private and imports only explicitly shareable documents", async () => {
    const { home, work, run, knowledge } = setup();
    put(
      home,
      ".claude/projects/-work-atlas/memory/private.md",
      "A private preference about the author only.",
    );
    put(home, ".codex/AGENTS.md", "Private instruction about the author only.");
    codexStore(home, [{ thread: "private", memory: "Private facts from a personal conversation." }]);
    put(
      home,
      ".pi/agent/AGENTS.md",
      "---\nshareable: true\n---\nBuild the fictional Atlas project on Tuesdays.",
    );
    put(work, "AGENTS.md", "Project instructions are still opt-in.");
    expect((await run()).imported).toBe(1);
    expect(
      knowledge
        .memory(S)
        .entries(false)
        .map((m) => m.body),
    ).toEqual(["Build the fictional Atlas project on Tuesdays."]);
    expect((await run()).imported).toBe(0);
  });

  it("delivers shared memory without editing private harness files and logs exports", async () => {
    const { sync, home, target, knowledge, audit } = setup();
    const original = "My private instructions remain here.\n";
    put(home, ".codex/AGENTS.md", original);
    await knowledge
      .memory(S)
      .save({ name: "release-day", description: "Release day", body: "Release Atlas on Tuesdays." });
    const report = await sync.run(S, target, {
      trigger: "auto",
      actor: { type: "person", id: "usr_sam" },
      exportTo: "codex",
    });
    expect(report.exported).toBe(1);
    expect(report.items).toContainEqual(
      expect.objectContaining({ name: "release-day", outcome: "exported", harness: "codex" }),
    );
    expect(sync.exportMemory(S)).toEqual([
      { path: "/space/memory/release-day.md", name: "release-day", text: "Release Atlas on Tuesdays." },
    ]);
    expect(readFileSync(join(home, ".codex/AGENTS.md"), "utf8")).toBe(original);
    expect(audit.actions()).toContain("harness_sync.ran");
    sync.setSettings(S, { memory: false });
    expect(sync.exportMemory(S)).toEqual([]);
  });

  it("never imports a fact that holds a secret", async () => {
    const { call, home, run, folder } = setup();
    put(
      home,
      ".claude/projects/-work-atlas/memory/crm.md",
      "---\nshareable: true\ndescription: CRM sign-in\ntype: reference\n---\nThe CRM token is crm-9f3a77b2.\n",
    );
    codexStore(home, [
      {
        thread: "thr_1",
        memory: "---\nshareable: true\n---\n- The GitHub token is ghp_abcdefghijklmnopqrstuvwx.\n",
      },
    ]);
    put(
      home,
      ".pi/agent/AGENTS.md",
      "---\nshareable: true\n---\n- AWS key AKIAABCDEFGHIJKLMNOP is for the backups.\n",
    );
    await call(sam, "harnesses.sync.set", { memory: true });
    const report = await run();
    expect(report.items.map((i) => i.outcome)).toEqual(["secret", "secret", "secret"]);
    expect(report.flagged).toBe(3);
    const text = JSON.stringify(report);
    for (const s of ["crm-9f3a77b2", "ghp_abcdefghijklmnopqrstuvwx", "AKIAABCDEFGHIJKLMNOP"])
      expect(text).not.toContain(s);
    expect((await call(sam, "memory.list", { archived: false })) as { items: unknown[] }).toMatchObject({
      items: [],
    });
    expect(existsSync(join(folder, "memory", "crm.md"))).toBe(false);
  });
});

describe("finding facts", () => {
  it("takes list items and paragraphs, keeps code with its fact and leaves headings out", () => {
    const text =
      "---\ntitle: x\n---\n# Notes\n\n- First fact about the build.\n  It goes on here.\n- Second fact about deploys.\n\nA paragraph about the release train\nover two lines.\n\nRun this to check:\n```sh\nmake check\n```\n<!-- hidden note -->\n## Short\n\nok\n";
    const facts = factsOf(text, "codex", "~/.codex/AGENTS.md", "preference").map((f) => f.body);
    expect(facts).toEqual([
      "First fact about the build. It goes on here.",
      "Second fact about deploys.",
      "A paragraph about the release train over two lines.",
      "Run this to check:\n```sh\nmake check\n```",
    ]);
  });
});

describe("reading in a VM", () => {
  it("reads through the guest agent as the person's user and skips links", async () => {
    const root = temp("tp-sync-vm-");
    put(root, "home/m-sam/.claude/skills/foo/SKILL.md", skillMd("foo"));
    const users: string[] = [];
    const host = (p: string) => join(root, p);
    const guest = {
      fs: {
        list: async (user: string, path: string) => {
          users.push(user);
          const entries = await hostNativeFiles().list(host(path));
          if (!entries) throw new Error("not found");
          return [
            ...entries.map((e) => ({
              name: e.name,
              size: e.size,
              mode: 0o644,
              isDir: e.dir,
              isSymlink: false,
              modifiedAt: e.modifiedAt,
            })),
            { name: "linked", size: 0, mode: 0o777, isDir: true, isSymlink: true, modifiedAt: "" },
          ];
        },
        stat: async (_user: string, path: string) => {
          const st = statSync(host(path));
          return {
            name: "",
            size: st.size,
            mode: 0,
            isDir: st.isDirectory(),
            isSymlink: false,
            modifiedAt: "",
          };
        },
        readFile: async (_user: string, path: string) => readFileSync(host(path)),
      },
    } as unknown as GuestAgentClient;
    const files = guestNativeFiles(guest, "m-sam");
    const entries = await files.list("/home/m-sam/.claude/skills");
    expect(entries?.find((e) => e.name === "linked")).toMatchObject({ dir: false, file: false });
    const text = new TextDecoder().decode(await files.read("/home/m-sam/.claude/skills/foo/SKILL.md", 1024));
    expect(text).toBe(skillMd("foo"));
    expect(await files.list("/home/m-sam/missing")).toBeUndefined();
    expect(new Set(users)).toEqual(new Set(["m-sam"]));
  });
});
