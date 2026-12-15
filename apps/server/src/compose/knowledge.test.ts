import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job, JobEvent } from "@turnpanel/api";
import { expect, it, vi } from "vitest";
import { Broker } from "../broker/broker.js";
import { linkSkillsOnDisk } from "../harnesses/skills-link.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FakeFacts, MemoryAudit } from "../testing/fakes.js";
import { composeKnowledge } from "./knowledge.js";
import { createLayout } from "./layout.js";

it.each([false, true])(
  "syncs before native linking and shares Claude skills and memory with Codex (initially off: %s)",
  async (initiallyOff) => {
    const root = mkdtempSync(join(tmpdir(), "tp-sync-launch-"));
    const spaceId = "spc_sync";
    const ownerId = "usr_sam";
    const db = Database.openMemory("space");
    const audit = new MemoryAudit();
    const facts = new FakeFacts().person(ownerId, "member").space(spaceId).member(ownerId, spaceId, "admin");
    const broker = new Broker(facts);
    const layout = createLayout({
      dataDir: root,
      nodeId: "node_test",
      isSuper: () => false,
      onHost: () => true,
    });
    const home = layout.home(spaceId, "m-sam");
    const native = join(home, ".claude/skills");
    for (const [name, body] of [
      ["release-notes", "Collect merged changes."],
      ["unsafe", "sk-abcdefghijklmnopqrstuv"],
    ] as const) {
      mkdirSync(join(native, name), { recursive: true });
      writeFileSync(
        join(native, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: Release guidance\n---\n${body}\n`,
      );
    }
    const parts = composeKnowledge({
      registry: new ToolRegistry(broker, audit),
      hub: new Hub(),
      broker,
      layout,
      audit,
      spaceSecrets: { secrets: () => ({ list: () => [] }) },
      models: { service: { embeddingModel: () => undefined } },
      space: () => ({ db }),
      transcript: () => [],
      linuxUser: () => "m-sam",
      personUser: () => "m-sam",
      onHost: () => true,
      job: () => undefined,
      guest: () => undefined,
      guestUsers: {},
      onError: (_message: string, error: unknown) => {
        throw error;
      },
    } as unknown as Parameters<typeof composeKnowledge>[0]);
    const job = { spaceId, ownerId, workdir: "/work/atlas", harness: "claude-code" } as Job;
    try {
      await parts.knowledge
        .memory(spaceId)
        .save({ name: "release-day", description: "Release day", body: "Release Atlas on Tuesdays." });
      const target = join(layout.folder(spaceId), "skills");
      if (initiallyOff) {
        db.run("insert into space_settings (key, value) values ('harness_sync', ?)", [
          JSON.stringify({ skills: false, memory: false }),
        ]);
        expect(await parts.syncBeforeLaunch(job)).toEqual([]);
        await linkSkillsOnDisk({ user: "m-sam", target, link: native });
        expect(existsSync(join(target, "release-notes/SKILL.md"))).toBe(false);
        db.run("update space_settings set value = ? where key = 'harness_sync'", [
          JSON.stringify({ skills: true, memory: true }),
        ]);
      }
      const guidance = await parts.syncBeforeLaunch(job);
      expect(guidance.join("\n")).toContain("Release Atlas on Tuesdays.");
      expect(existsSync(join(target, "release-notes/SKILL.md"))).toBe(true);
      expect(existsSync(join(target, "unsafe"))).toBe(false);
      await linkSkillsOnDisk({ user: "m-sam", target, link: native });
      expect(existsSync(join(target, "unsafe"))).toBe(false);
      const codex = join(home, ".codex/skills");
      await linkSkillsOnDisk({ user: "m-sam", target, link: join(codex, "space") });
      expect(readFileSync(join(codex, "space/release-notes/SKILL.md"), "utf8")).toContain(
        "Collect merged changes.",
      );
      expect((await parts.syncBeforeLaunch({ ...job, harness: "codex" })).join("\n")).toContain(
        "Release Atlas on Tuesdays.",
      );
      expect(db.all("select id from skill_revisions where author like '%harness-sync%'")).toHaveLength(1);
      expect(parts.knowledge.memory(spaceId).entries(false)).toHaveLength(1);
      expect(audit.actions()).toContain("harness_sync.ran");
    } finally {
      await parts.knowledge.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("keeps one maintenance run for a replayed turn and resumes queued work when the space opens", async () => {
  const root = mkdtempSync(join(tmpdir(), "tp-maintenance-"));
  const spaceId = "spc_learn";
  const jobId = "job_release";
  const at = new Date().toISOString();
  const db = Database.openMemory("space");
  const hub = new Hub();
  const audit = new MemoryAudit();
  const broker = new Broker(new FakeFacts());
  const end = {
    kind: "turn.ended",
    jobId,
    spaceId,
    seq: 2,
    at,
    id: "evt_done",
    data: { outcome: "done" },
  } as JobEvent;
  const evidence = "Correction: the release check must collect merged changes first.";
  const messages = [
    {
      kind: "message.user",
      jobId,
      spaceId,
      seq: 1,
      at,
      id: "evt_message",
      data: { text: evidence },
    } as JobEvent,
    end,
  ];
  db.run(
    "insert into jobs (id, harness, owner_id, created_by, status, workdir, created_at, updated_at) values (?, 'pi', 'usr_sam', '{}', 'done', '/work', ?, ?)",
    [jobId, at, at],
  );
  db.run("insert into space_settings (key, value) values ('background_model', ?)", [
    JSON.stringify("legacy"),
  ]);
  const layout = createLayout({
    dataDir: root,
    nodeId: "node_test",
    isSuper: () => false,
    onHost: () => true,
  });
  const agent = { harness: "codex", model: "gpt-example", personId: "usr_sam" };
  const skill =
    "---\nname: release-notes\ndescription: Prepare release notes\n---\nCollect merged changes.\n";
  const reply = JSON.stringify({
    memories: [],
    skills: [{ name: "release-notes", content: skill, evidence }],
  });
  const nativeComplete = vi.fn(async () => reply);
  const start = (complete: (prompt: string) => Promise<string>) =>
    composeKnowledge({
      registry: new ToolRegistry(broker, audit),
      hub,
      broker,
      layout,
      audit,
      spaceSecrets: { secrets: () => ({ list: () => [] }) },
      models: { service: { embeddingModel: () => undefined }, backgroundModel: () => ({ complete }) },
      agentModel: (id: string, choice: unknown) => {
        expect(id).toBe(spaceId);
        expect(choice).toEqual(agent);
        return { complete: nativeComplete };
      },
      space: () => ({ db }),
      transcript: () => messages,
      job: () => ({ id: jobId, workdir: "/work" }),
      learningDebounceMs: 0,
      onError: () => {},
    } as unknown as Parameters<typeof composeKnowledge>[0]);
  const failed = start(async () => {
    throw new Error("temporarily unavailable");
  });
  const detach = failed.attachCurator();
  try {
    hub.publish(`job:${jobId}`, end);
    hub.publish(`job:${jobId}`, end);
    await expect
      .poll(() => db.get("select status, attempts from memory_maintenance where job_id is not null"))
      .toMatchObject({ status: "pending", attempts: 1 });
    expect(db.all("select seq from memory_maintenance where job_id is not null")).toHaveLength(1);
    detach();
    await failed.knowledge.close();

    messages.push({ ...messages[0], seq: 3, id: "evt_repeat" } as JobEvent, {
      ...end,
      seq: 4,
      id: "evt_repeat_done",
    });
    db.run("insert into memory_maintenance (job_id, seq, created_at, next_attempt_at) values (?, 4, 1, 1)", [
      jobId,
    ]);
    db.run("update memory_maintenance set next_attempt_at = 0");
    db.run("insert into space_settings (key, value) values ('background_agent', ?)", [JSON.stringify(agent)]);
    const legacyComplete = vi.fn(async () => {
      throw new Error("legacy provider must stay unused");
    });
    const recovered = start(legacyComplete);
    const stopRecovered = recovered.attachCurator();
    try {
      await recovered.open(spaceId);
      await expect
        .poll(() => db.get("select status, prompt, reply from memory_maintenance where job_id is not null"))
        .toMatchObject({
          status: "done",
          prompt: expect.stringContaining(evidence),
          reply,
        });
      const library = recovered.knowledge.skills(spaceId);
      const proposal = library.revisions({ skill: "release-notes", status: "proposed" })[0];
      expect(proposal).toBeDefined();
      library.apply(proposal?.id ?? "");
      const codexSkills = join(layout.home(spaceId, "m-sam"), ".codex", "skills", "space");
      await linkSkillsOnDisk({
        user: "m-sam",
        target: join(layout.folder(spaceId), "skills"),
        link: codexSkills,
      });
      expect(readFileSync(join(codexSkills, "release-notes/SKILL.md"), "utf8")).toBe(skill);
      expect(nativeComplete).toHaveBeenCalledOnce();
      expect(legacyComplete).not.toHaveBeenCalled();
      expect(
        db.get("select status, reason from memory_maintenance where job_id = ? and seq = 4", [jobId]),
      ).toMatchObject({ status: "done", reason: "batched" });

      db.run("insert into memory_maintenance_budget values (?, 20000)", [
        Math.floor(Date.now() / 86_400_000),
      ]);
      const next = { ...end, seq: 6, id: "evt_new_done" };
      messages.push(
        {
          ...messages[0],
          seq: 5,
          id: "evt_new",
          data: { text: "Correction: the release tag must be signed." },
        } as JobEvent,
        next,
      );
      hub.publish(`job:${jobId}`, next);
      await expect
        .poll(() =>
          db.get("select status, reason from memory_maintenance where job_id = ? and seq = 6", [jobId]),
        )
        .toMatchObject({ status: "done", reason: "learning" });
      expect(nativeComplete).toHaveBeenCalledTimes(2);
    } finally {
      stopRecovered();
      await recovered.knowledge.close();
    }
  } finally {
    detach();
    await failed.knowledge.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("uses the maintenance queue for private Director notes with no background model or harness sync", async () => {
  const root = mkdtempSync(join(tmpdir(), "tp-director-memory-"));
  const spaceId = "spc_personal";
  const db = Database.openMemory("space");
  const audit = new MemoryAudit();
  const broker = new Broker(new FakeFacts());
  const layout = createLayout({
    dataDir: root,
    nodeId: "node_test",
    isSuper: () => false,
    onHost: () => true,
  });
  const errors: unknown[] = [];
  const parts = composeKnowledge({
    registry: new ToolRegistry(broker, audit),
    hub: new Hub(),
    broker,
    layout,
    audit,
    spaceSecrets: { secrets: () => ({ list: () => [] }) },
    models: { service: { embeddingModel: () => undefined } },
    space: () => ({ db }),
    onHost: () => true,
    transcript: () => [],
    job: () => undefined,
    director: {
      owner: () => "usr_sam",
      active: () => spaceId,
      archivedDelegation: (id: string, job: string) => id === "usr_sam" && job === "job_old",
      isDirector: () => true,
      request: () => "atlas",
    },
    onError: (_message: string, err: unknown) => errors.push(err),
  } as unknown as Parameters<typeof composeKnowledge>[0]);
  try {
    db.run("insert into space_settings (key,value) values ('harness_sync', ?)", [
      JSON.stringify({ skills: false, memory: false }),
    ]);
    const memory = parts.knowledge.memory(spaceId);
    const save = (name: string, body: string, automatic = true, pinned = false) =>
      memory.save({ name, description: "Release", body, automatic, pinned, kind: "project" });
    await save("focus-job_old", "Release the project");
    await save("focus-job_open", "Open question");
    await save("focus-expired", "Expires 2020-01-01\nFollow up");
    await save("focus-pinned", "Resolved", true, true);
    await save("focus-checked", "Resolved\nDone");
    await save("focus-manual", "Resolved", false);
    await save("focus-edited", "Pending");
    await save("focus-edited", "Resolved", false);
    await save("atlas", "Atlas ships weekly");
    await save("duplicate", "Atlas ships weekly");
    db.run("update memory_index set updated_at = '2020-01-01T00:00:00Z'");
    await parts.open(spaceId);
    await expect
      .poll(() => db.all("select schedule from memory_maintenance where status = 'done'"))
      .toHaveLength(3);
    expect(errors).toEqual([]);
    expect(
      memory
        .entries(true)
        .map((n) => n.name)
        .sort(),
    ).toEqual(["duplicate", "focus-checked", "focus-expired", "focus-job_old"]);
    expect(memory.list().map((n) => n.name)).toContain("focus-job_open");
    await expect(save("focus-checked", "Bring back")).rejects.toThrow(/archived/);
    await memory.restore("focus-checked");
    await memory.forget("duplicate", { archived: true });
    await expect(save("duplicate", "Bring back")).rejects.toThrow(/forgotten/);
    const job = { id: "job_director", spaceId, ownerId: "usr_sam", workdir: "/work" } as Job;
    await memory.save({ name: "style", kind: "preference", description: "Tone", body: "Keep it brief" });
    for (let i = 0; i < 12; i++) await save(`big-${i}`, `Atlas ${"z".repeat(2000)}`, false, true);
    const brief = (await parts.syncBeforeLaunch(job)).join("\n");
    expect(brief).toContain("Keep it brief");
    expect(brief).toContain("Open question");
    expect(brief).not.toContain("Follow up");
    expect(brief.length).toBeLessThanOrEqual(12000);
    db.run("insert into space_settings (key,value) values ('memory.inject','false')");
    expect(await parts.syncBeforeLaunch(job)).toEqual([]);
    await parts.forget(spaceId);
    await parts.open(spaceId);
    expect(
      db.all("select schedule from memory_maintenance where schedule in ('daily','weekly')"),
    ).toHaveLength(2);
    expect(parts.knowledge.memory(spaceId).read("focus-checked").body).toContain("Resolved");
  } finally {
    await parts.forget(spaceId);
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
