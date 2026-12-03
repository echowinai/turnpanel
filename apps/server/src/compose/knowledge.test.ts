import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job } from "@turnpanel/api";
import { expect, it } from "vitest";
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
