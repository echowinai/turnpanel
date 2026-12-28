import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skillTools } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { SpaceFiles } from "../files/space-files.js";
import { registerFileTools } from "../files/tools.js";
import { Curator } from "../memory/curator.js";
import { applySkillCorrections, repairSkillLinks } from "../memory/skill-upkeep.js";
import { registerMemoryTools } from "../memory/tools.js";
import { ToolRegistry } from "../registry/registry.js";
import { builtinSkills } from "../skills/builtin.js";
import { registerSkillTools } from "../skills/tools.js";
import { Database } from "../storage/database.js";
import { apiKey, FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { getPrompt, listPrompts, listResources, readResource } from "./mcp-providers.js";
import { SpaceKnowledge } from "./space-knowledge.js";

const S = "spc_alpha";
const facts = new FakeFacts()
  .person("usr_sam", "member")
  .person("usr_priya", "member")
  .person("usr_root", "owner")
  .space(S)
  .member("usr_sam", S, "member")
  .member("usr_priya", S, "viewer");

const closers: SpaceKnowledge[] = [];
afterEach(async () => {
  for (const k of closers.splice(0)) await k.close();
});

function setup(policy: "apply" | "propose" = "apply") {
  const folder = mkdtempSync(join(tmpdir(), "tp-know-"));
  const db = Database.openMemory("space");
  const audit = new MemoryAudit();
  const knowledge = new SpaceKnowledge({
    db: () => db,
    folder: () => folder,
    secrets: () => () => [{ name: "CRM_TOKEN", value: "crm-9f3a77b2" }],
    audit,
    defaultSkillPolicy: () => policy,
  });
  closers.push(knowledge);
  const files = new SpaceFiles({
    folder: () => folder,
    mounts: () => [],
    guest: () => undefined,
    linuxUser: () => "m-sam",
    secrets: () => () => [{ name: "CRM_TOKEN", value: "crm-9f3a77b2" }],
    afterSpaceWrite: knowledge.afterSpaceWrite,
  });
  const broker = new Broker(facts);
  const registry = new ToolRegistry(broker, audit);
  registerMemoryTools(registry, knowledge);
  registerSkillTools(registry, {
    skills: knowledge.skills,
    mayAddSkills: (principal, spaceId) => broker.decide(principal, skillTools.skillsEdit, spaceId, {}),
  });
  registerFileTools(registry, { files });
  const call = (principal: ReturnType<typeof session>, tool: string, input: unknown) =>
    registry.call({ principal, tool, space: S, input });
  return { folder, audit, knowledge, registry, call };
}

const sam = session("usr_sam");
const skillMd = (name: string) =>
  `---\nname: ${name}\ndescription: Writes release notes\n---\nCollect merged changes.\n`;

describe("memory tools", () => {
  it("save, search and forget, each audited", async () => {
    const { call, audit } = setup();
    await call(sam, "memory.save", {
      name: "release-owner",
      description: "Who signs off releases",
      kind: "project",
      body: "Priya Shah signs off releases.",
    });
    const found = (await call(sam, "memory.search", { query: "who signs releases" })) as {
      items: { name: string }[];
    };
    expect(found.items[0]?.name).toBe("release-owner");
    await call(sam, "memory.forget", { name: "release-owner" });
    await expect(call(sam, "memory.forget", { name: "release-owner" })).rejects.toMatchObject({
      code: "not_found",
    });
    expect(audit.actions().filter((a) => a.startsWith("memory."))).toEqual([
      "memory.saved",
      "memory.forgotten",
    ]);
  });

  it("lets viewers search but not save", async () => {
    const { call } = setup();
    const priya = session("usr_priya");
    await expect(call(priya, "memory.search", { query: "" })).resolves.toBeDefined();
    await expect(
      call(priya, "memory.save", { name: "a", description: "d", body: "b" }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("refuses secrets with an error that names the pattern", async () => {
    const { call, audit } = setup();
    const err = await call(sam, "memory.save", { name: "a", description: "d", body: "crm-9f3a77b2" }).catch(
      (e) => e,
    );
    expect(err).toMatchObject({ code: "invalid_input" });
    expect(JSON.stringify((err as Error).message)).not.toContain("crm-9f3a77b2");
    expect(audit.actions()).not.toContain("memory.saved");
  });
});

describe("memory screen tools", () => {
  const save = (call: ReturnType<typeof setup>["call"], name: string, pinned = false) =>
    call(sam, "memory.save", {
      name,
      description: `About ${name}`,
      kind: "project",
      body: `Text of ${name}.`,
      pinned,
    });

  it("lists with text, archives, restores and deletes from the archive", async () => {
    const { call, knowledge } = setup();
    await save(call, "release-owner", true);
    await save(call, "office-wifi");
    const live = (await call(sam, "memory.list", {})) as {
      items: { name: string; body: string; pinned: boolean }[];
      archivedCount: number;
    };
    expect(live.items.map((m) => m.name)).toEqual(["release-owner", "office-wifi"]);
    expect(live.items[0]?.body).toBe("Text of release-owner.");

    await call(sam, "memory.archive", { name: "office-wifi" });
    const after = (await call(sam, "memory.list", {})) as { items: unknown[]; archivedCount: number };
    expect(after.items).toHaveLength(1);
    expect(after.archivedCount).toBe(1);
    const archived = (await call(sam, "memory.list", { archived: true })) as {
      items: { name: string; archived: boolean }[];
    };
    expect(archived.items).toMatchObject([{ name: "office-wifi", archived: true }]);
    // out of search while archived
    const found = (await call(sam, "memory.search", { query: "office-wifi" })) as { items: unknown[] };
    expect(found.items).toHaveLength(0);
    expect(
      knowledge
        .memory(S)
        .list()
        .map((m) => m.name),
    ).toEqual(["release-owner"]);

    await call(sam, "memory.restore", { name: "office-wifi" });
    expect(((await call(sam, "memory.list", {})) as { items: unknown[] }).items).toHaveLength(2);

    await call(sam, "memory.archive", { name: "office-wifi" });
    await call(sam, "memory.forget", { name: "office-wifi", archived: true });
    expect(((await call(sam, "memory.list", { archived: true })) as { items: unknown[] }).items).toHaveLength(
      0,
    );
  });

  it("refuses to restore over a live memory and to archive what is missing", async () => {
    const { call } = setup();
    await save(call, "a-note");
    await call(sam, "memory.archive", { name: "a-note" });
    await save(call, "a-note");
    await expect(call(sam, "memory.restore", { name: "a-note" })).rejects.toMatchObject({ code: "conflict" });
    await expect(call(sam, "memory.archive", { name: "ghost" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("lets viewers list but not archive", async () => {
    const { call } = setup();
    const priya = session("usr_priya");
    await expect(call(priya, "memory.list", {})).resolves.toBeDefined();
    await expect(call(priya, "memory.archive", { name: "x" })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("settings default on, change only for an admin, and stop memory reaching jobs", async () => {
    const { call, knowledge } = setup();
    await save(call, "release-owner", true);
    const root = session("usr_root");
    expect(await call(sam, "memory.settings.get", {})).toEqual({
      inject: true,
      pastJobSearch: true,
      curator: true,
    });
    await expect(call(sam, "memory.settings.set", { inject: false })).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(knowledge.pinnedMemories(S)).toHaveLength(1);
    expect(knowledge.instructions(S).some((i) => i.file === "memory/MEMORY.md")).toBe(true);
    const now = await call(root, "memory.settings.set", { inject: false, curator: false });
    expect(now).toEqual({ inject: false, pastJobSearch: true, curator: false });
    expect(knowledge.pinnedMemories(S)).toEqual([]);
    expect(knowledge.instructions(S).some((i) => i.file === "memory/MEMORY.md")).toBe(false);
  });
});

describe("skills tools", () => {
  it("edits as a key, proposes under a propose policy, and only an admin reviews", async () => {
    const { call, audit } = setup("propose");
    const key = apiKey("usr_sam", "manage", [S]);
    const first = (await call(key, "skills.edit", {
      skill: "release-notes",
      path: "SKILL.md",
      content: skillMd("release-notes"),
    })) as {
      revision: { id: string; status: string };
    };
    expect(first.revision.status).toBe("proposed");
    await expect(call(key, "skills.review", { decision: "list" })).rejects.toMatchObject({
      code: "forbidden",
    });

    const root = session("usr_root");
    const listed = (await call(root, "skills.review", {})) as { items: { id: string }[] };
    expect(listed.items).toHaveLength(1);
    await call(root, "skills.review", { revisionId: first.revision.id, decision: "apply" });
    expect(
      ((await call(key, "skills.find", { query: "release" })) as { items: unknown[] }).items,
    ).toHaveLength(1);

    // a person editing in the UI applies at once, even under propose
    const edit = (await call(session("usr_sam"), "skills.edit", {
      skill: "release-notes",
      path: "SKILL.md",
      old: "Collect",
      new: "Gather",
    })) as { revision: { status: string } };
    expect(edit.revision.status).toBe("applied");
    expect(audit.actions().filter((a) => a.startsWith("skill."))).toEqual([
      "skill.edited",
      "skill.revision_reviewed",
      "skill.edited",
    ]);
  });

  it("is not available to jobs for install or review", async () => {
    const { call } = setup();
    await expect(call(jobToken("usr_sam", S), "skills.install", { from: "/tmp/x" })).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});

describe("skills screen tools", () => {
  it("removes a skill, keeps its history, rolls back and configures self-evolving", async () => {
    const { call } = setup();
    const root = session("usr_root");
    await call(sam, "skills.edit", { skill: "notes", content: skillMd("notes") });
    await call(sam, "skills.edit", { skill: "notes", old: "Collect", new: "Gather" });
    const h = (await call(sam, "skills.history", { skill: "notes" })) as {
      items: { revision: number }[];
      current: number;
    };
    expect(h.items.map((r) => r.revision)).toEqual([2, 1]);
    await call(sam, "skills.rollback", { skill: "notes", revision: 1 });
    expect(
      ((await call(sam, "skills.use", { skill: "notes" })) as { instructions: string }).instructions,
    ).toContain("Collect");

    await expect(
      call(sam, "skills.configure", { skill: "notes", selfEvolving: false }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    await call(root, "skills.configure", { skill: "notes", selfEvolving: false });
    const found = (await call(sam, "skills.find", {})) as {
      items: { name: string; selfEvolving: boolean }[];
    };
    expect(found.items.find((i) => i.name === "notes")?.selfEvolving).toBe(false);

    await call(sam, "skills.remove", { skill: "notes" });
    expect(
      ((await call(sam, "skills.find", {})) as { items: { name: string }[] }).items.map((i) => i.name),
    ).toEqual(builtinSkills().map((s) => s.name));
    await expect(call(sam, "skills.remove", { skill: "notes" })).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("copying a skill to another space", () => {
  const A = "spc_alpha";
  const B = "spc_beta";
  const C = "spc_gamma";
  const D = "spc_delta";
  const spaces = new FakeFacts()
    .person("usr_sam", "member")
    .space(A)
    .space(B)
    .space(C)
    .space(D)
    .member("usr_sam", A, "member")
    .member("usr_sam", B, "member")
    .member("usr_sam", C, "viewer");

  function twoSpaces() {
    const folders = new Map<string, string>();
    const dbs = new Map<string, Database>();
    const folder = (id: string) => {
      if (!folders.has(id)) folders.set(id, mkdtempSync(join(tmpdir(), `tp-copy-${id}-`)));
      return folders.get(id) as string;
    };
    const db = (id: string) => {
      if (!dbs.has(id)) dbs.set(id, Database.openMemory("space"));
      return dbs.get(id) as Database;
    };
    const audit = new MemoryAudit();
    const knowledge = new SpaceKnowledge({
      db,
      folder,
      secrets: () => () => [{ name: "CRM_TOKEN", value: "crm-9f3a77b2" }],
      audit,
    });
    closers.push(knowledge);
    const broker = new Broker(spaces);
    const registry = new ToolRegistry(broker, audit);
    registerSkillTools(registry, {
      skills: knowledge.skills,
      mayAddSkills: (principal, spaceId) => broker.decide(principal, skillTools.skillsEdit, spaceId, {}),
    });
    const call = (principal: ReturnType<typeof session>, space: string, tool: string, input: unknown) =>
      registry.call({ principal, tool, space, input });
    const skillDir = (space: string, name: string) => join(folder(space), "skills", name);
    return { call, audit, knowledge, skillDir };
  }

  type Copied = { status: string; name: string; suggestedName: string | null };

  it("copies SKILL.md and every bundled file, binary ones too, as an independent copy", async () => {
    const { call, skillDir, audit } = twoSpaces();
    await call(sam, A, "skills.edit", { skill: "notes", content: skillMd("notes") });
    await call(sam, A, "skills.edit", { skill: "notes", path: "scripts/run.sh", content: "echo hi\n" });
    await call(sam, A, "skills.edit", {
      skill: "notes",
      path: "references/style.md",
      content: "Be brief.\n",
    });
    mkdirSync(join(skillDir(A, "notes"), "assets"));
    writeFileSync(join(skillDir(A, "notes"), "assets", "logo.png"), Buffer.from([0x89, 0x50, 0, 1, 2]));

    const out = (await call(sam, A, "skills.copy", { skill: "notes", toSpace: B })) as Copied;
    expect(out).toMatchObject({ status: "copied", name: "notes", suggestedName: null });
    for (const rel of ["SKILL.md", "scripts/run.sh", "references/style.md", "assets/logo.png"]) {
      expect(readFileSync(join(skillDir(B, "notes"), rel))).toEqual(
        readFileSync(join(skillDir(A, "notes"), rel)),
      );
    }
    const inB = (await call(sam, B, "skills.find", {})) as { items: { name: string }[] };
    expect(inB.items.map((i) => i.name)).toContain("notes");
    expect(
      audit.events.find((e) => e.action === "skill.edited" && e.target?.space === B)?.details,
    ).toMatchObject({
      copiedFrom: { space: A, skill: "notes" },
    });

    // Later edits in one space don't reach the other.
    await call(sam, B, "skills.edit", { skill: "notes", old: "Collect", new: "Gather" });
    const a = (await call(sam, A, "skills.use", { skill: "notes" })) as { instructions: string };
    expect(a.instructions).toContain("Collect merged changes.");
  });

  it("asks on a name clash, then replaces or keeps both only when told", async () => {
    const { call, skillDir } = twoSpaces();
    await call(sam, A, "skills.edit", { skill: "notes", content: skillMd("notes") });
    const theirs = "---\nname: notes\ndescription: B's own notes\n---\nKeep this.\n";
    await call(sam, B, "skills.edit", { skill: "notes", content: theirs });

    const asked = (await call(sam, A, "skills.copy", { skill: "notes", toSpace: B })) as Copied;
    expect(asked).toMatchObject({ status: "conflict", name: "notes", suggestedName: "notes-copy" });
    expect(readFileSync(join(skillDir(B, "notes"), "SKILL.md"), "utf8")).toBe(theirs);

    const both = (await call(sam, A, "skills.copy", {
      skill: "notes",
      toSpace: B,
      onConflict: "keep_both",
    })) as Copied;
    expect(both).toMatchObject({ status: "copied", name: "notes-copy" });
    expect(readFileSync(join(skillDir(B, "notes"), "SKILL.md"), "utf8")).toBe(theirs);
    const copy = (await call(sam, B, "skills.use", { skill: "notes-copy" })) as { instructions: string };
    expect(copy.instructions).toContain("name: notes-copy");
    expect(copy.instructions).toContain("Collect merged changes.");

    const again = (await call(sam, A, "skills.copy", {
      skill: "notes",
      toSpace: B,
      onConflict: "keep_both",
    })) as Copied;
    expect(again.name).toBe("notes-copy-2");

    const replaced = (await call(sam, A, "skills.copy", {
      skill: "notes",
      toSpace: B,
      onConflict: "replace",
    })) as Copied;
    expect(replaced).toMatchObject({ status: "replaced", name: "notes" });
    expect(readFileSync(join(skillDir(B, "notes"), "SKILL.md"), "utf8")).toBe(skillMd("notes"));
    const history = (await call(sam, B, "skills.history", { skill: "notes" })) as { items: unknown[] };
    expect(history.items).toHaveLength(2);
    // The original is untouched by every copy.
    expect(readFileSync(join(skillDir(A, "notes"), "SKILL.md"), "utf8")).toBe(skillMd("notes"));
  });

  it("refuses spaces the person isn't in, can only view, or the same space", async () => {
    const { call, skillDir } = twoSpaces();
    await call(sam, A, "skills.edit", { skill: "notes", content: skillMd("notes") });
    await expect(call(sam, A, "skills.copy", { skill: "notes", toSpace: D })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(call(sam, A, "skills.copy", { skill: "notes", toSpace: C })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(call(sam, A, "skills.copy", { skill: "notes", toSpace: A })).rejects.toMatchObject({
      code: "invalid_input",
    });
    // Nor can a person copy out of a space they aren't in.
    await call(sam, B, "skills.edit", { skill: "plans", content: skillMd("plans") });
    await expect(
      call(session("usr_sam"), D, "skills.copy", { skill: "plans", toSpace: B }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(existsSync(skillDir(D, "notes"))).toBe(false);
    expect(existsSync(skillDir(C, "notes"))).toBe(false);
  });

  it("refuses a key that doesn't cover the other space, and the built-in skill", async () => {
    const { call } = twoSpaces();
    await call(sam, A, "skills.edit", { skill: "notes", content: skillMd("notes") });
    await expect(
      call(apiKey("usr_sam", "manage", [A]), A, "skills.copy", { skill: "notes", toSpace: B }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      call(sam, A, "skills.copy", { skill: "build-apps", toSpace: B, onConflict: "keep_both" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("file tools", () => {
  it("audit writes and deletes, and a write to memory is indexed at once", async () => {
    const { call, audit, knowledge } = setup();
    const job = jobToken("usr_sam", S);
    await call(job, "files.write", {
      path: "/space/memory/standup-time.md",
      content: "---\nname: standup-time\ndescription: When standup is\nkind: project\n---\n9:30 daily.\n",
    });
    await knowledge.memory(S).idle();
    expect(
      knowledge
        .memory(S)
        .list()
        .map((m) => m.name),
    ).toEqual(["standup-time"]);
    await call(job, "files.write", { path: "/space/memory/standup-time.md", delete: true });
    expect(audit.actions().filter((a) => a.startsWith("file."))).toEqual(["file.written", "file.deleted"]);
    expect(audit.events.find((e) => e.action === "file.written")?.details).toEqual({
      size: expect.any(Number),
    });
  });

  it("refuses traversal through the tool", async () => {
    const { call } = setup();
    await expect(
      call(jobToken("usr_sam", S), "files.read", { path: "/space/../../etc/passwd" }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("context and MCP providers", () => {
  it("offers instruction files, the memory index and pinned memories", async () => {
    const { knowledge, folder, call } = setup();
    writeFileSync(join(folder, "AGENTS.md"), "Be brief.\n");
    writeFileSync(join(folder, "SOUL.md"), "  \n");
    await call(sam, "memory.save", {
      name: "tone",
      description: "Tone of voice",
      body: "Plain words.",
      pinned: true,
    });
    await call(sam, "memory.save", { name: "other", description: "Other", body: "Not pinned." });
    expect(knowledge.instructions(S).map((i) => i.file)).toEqual(["AGENTS.md", "memory/MEMORY.md"]);
    expect(knowledge.pinnedMemories(S)).toEqual([
      { path: "/space/memory/tone.md", name: "tone", text: "Plain words.\n" },
    ]);
  });

  it("lists memory and skill resources and each skill as a prompt", async () => {
    const { knowledge, call } = setup();
    await call(sam, "memory.save", { name: "tone", description: "Tone of voice", body: "Plain words." });
    await call(sam, "skills.edit", {
      skill: "release-notes",
      path: "SKILL.md",
      content: skillMd("release-notes"),
    });
    const resources = listResources(knowledge, S);
    expect(resources.map((r) => r.uri)).toEqual([
      `turnpanel://spaces/${S}/memory/tone`,
      ...[...builtinSkills().map((s) => s.name), "release-notes"]
        .sort((a, b) => a.localeCompare(b))
        .map((name) => `turnpanel://spaces/${S}/skills/${name}`),
    ]);
    expect(readResource(knowledge, S, resources[0]?.uri ?? "").text).toContain("Plain words.");
    expect(() => readResource(knowledge, S, `turnpanel://spaces/${S}/jobs/x`)).toThrow(/no resource/);
    expect(listPrompts(knowledge, S).find((p) => p.name === "release-notes")).toEqual({
      name: "release-notes",
      description: "Writes release notes",
    });
    expect(getPrompt(knowledge, S, "release-notes").messages[0]?.text).toContain("Collect merged changes");
  });

  it("retries a malformed background reply once and keeps the library unchanged", async () => {
    const { knowledge } = setup();
    let calls = 0;
    const curator = new Curator({
      memory: knowledge.memory(S),
      skills: knowledge.skills(S),
      model: () => ({
        complete: async () => {
          calls++;
          return "I cannot produce JSON.";
        },
      }),
    });
    const result = await curator.capture("A source correction.", {
      jobId: "job_example",
      seq: 4,
      queued: true,
    });
    expect(calls).toBe(2);
    expect(result.skipped).toEqual([{ name: "curator", reason: "invalid response after one retry" }]);
    expect(result.saved).toEqual([]);
    expect(result.skillProposals).toBeUndefined();
  });

  it("publishes exact prose corrections and unambiguous local link repairs without a model", () => {
    const { knowledge } = setup();
    const skills = knowledge.skills(S);
    const original = `${skillMd("release-notes")}\n[Checklist](references/old/checklist.md)\n`;
    skills.edit({ skill: "release-notes", path: "SKILL.md", content: original }, {}, { direct: true });
    skills.edit(
      { skill: "release-notes", path: "references/new/checklist.md", content: "# Checklist" },
      {},
      { direct: true },
    );
    const quoted =
      "Correction: In skill `release-notes`, replace `Collect merged changes.` with `Collect published changes.`.";
    expect(applySkillCorrections(skills, `Job job_example, event 2: Job result: ${quoted}`)).toEqual([]);
    expect(
      applySkillCorrections(skills, `Job job_example, event 2: User correction: ${quoted}`),
    ).toHaveLength(1);
    expect(repairSkillLinks(skills)).toHaveLength(1);
    expect(skills.use("release-notes").instructions).toContain("Collect published changes.");
    expect(skills.use("release-notes").instructions).toContain("](references/new/checklist.md)");
    expect(repairSkillLinks(skills)).toEqual([]);
  });

  it("limits hybrid recall to the requesting working folder while keeping existing shared memories", async () => {
    const { knowledge } = setup();
    const memory = knowledge.memory(S);
    await memory.save({ name: "general-release", description: "Release", body: "Release checklist." });
    await memory.save({
      name: "atlas-release",
      description: "Release Atlas",
      kind: "project",
      body: "Release checklist.",
      workdir: "/work/atlas",
    });
    await memory.save({
      name: "harbor-release",
      description: "Release Harbor",
      kind: "project",
      body: "Release checklist.",
      workdir: "/work/harbor",
    });
    expect((await memory.search("release checklist", 8, "/work/atlas")).map((m) => m.name).sort()).toEqual([
      "atlas-release",
      "general-release",
    ]);
  });

  it("keeps shared memory revisions through archiving and removes them on forget", async () => {
    const { call } = setup();
    await call(sam, "memory.save", { name: "release-day", description: "Release day", body: "Monday." });
    await call(sam, "memory.save", { name: "release-day", body: "Tuesday." });
    await call(sam, "memory.archive", { name: "release-day" });
    const history = { name: "release-day" };
    await expect(call(sam, "memory.history", history)).resolves.toMatchObject({
      items: [
        { content: expect.stringContaining("Tuesday.") },
        { content: expect.stringContaining("Monday.") },
      ],
    });
    await call(sam, "memory.forget", { ...history, archived: true });
    await expect(call(sam, "memory.history", history)).resolves.toEqual({ items: [] });
  });

  it("limits maintenance history to admins and hides expired chat text", async () => {
    const { knowledge, call } = setup();
    const db = knowledge.db(S);
    const now = Date.now();
    db.run(
      "insert into jobs (id, harness, owner_id, created_by, status, created_at, updated_at) values (?, 'pi', 'usr_sam', '{}', 'done', ?, ?)",
      ["job_release", new Date(now).toISOString(), new Date(now).toISOString()],
    );
    for (const [seq, date] of [
      [1, now - 31 * 24 * 60 * 60_000],
      [2, now],
    ] as const) {
      db.run(
        "insert into memory_maintenance (job_id, seq, created_at, next_attempt_at, status, prompt, reply) values (?, ?, ?, ?, 'done', ?, ?)",
        ["job_release", seq, date, date, "Prompt", "Reply"],
      );
    }
    await expect(call(sam, "memory.maintenance.history", {})).rejects.toMatchObject({ code: "forbidden" });
    await expect(call(session("usr_root"), "memory.maintenance.history", {})).resolves.toMatchObject({
      items: [
        { seq: 2, prompt: "Prompt", reply: "Reply" },
        { seq: 1, prompt: null, reply: null },
      ],
    });
  });

  it("proposes a shared skill with evidence and publishes it only after review", async () => {
    const { knowledge } = setup();
    const skills = knowledge.skills(S);
    const evidence = "The release check passed after collecting merged changes.";
    const curator = new Curator({
      memory: knowledge.memory(S),
      skills,
      model: () => ({
        complete: async () =>
          JSON.stringify({
            memories: [],
            skills: [{ name: "release-notes", content: skillMd("release-notes"), evidence }],
          }),
      }),
    });
    const source = { jobId: "job_release", seq: 24 };
    expect(await curator.capture("No supporting evidence here.", source)).toEqual({ saved: [], skipped: [] });
    const result = await curator.capture(evidence, source);
    const id = result.skillProposals?.[0] as string;
    expect(skills.list().some((skill) => skill.name === "release-notes")).toBe(false);
    expect(skills.revisions({ status: "proposed" })).toMatchObject([{ id, skill: "release-notes" }]);
    expect((await curator.capture(evidence, source)).skillProposals).toEqual([id]);
    skills.apply(id);
    expect(skills.use("release-notes").instructions).toBe(skillMd("release-notes"));
  });

  it("curator does nothing until a background model is set", async () => {
    const { knowledge } = setup();
    expect(await knowledge.curator(S).capture("Sam: we deploy on Tuesdays")).toEqual({
      saved: [],
      skipped: [],
    });
  });
});
