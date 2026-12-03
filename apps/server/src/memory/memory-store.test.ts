import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../storage/database.js";
import { MemoryAudit } from "../testing/fakes.js";
import { Curator } from "./curator.js";
import { type Embedder, HashingEmbedder } from "./embedder.js";
import { MemoryStore } from "./memory-store.js";

const open: MemoryStore[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

function setup(extra: { embedder?: () => Embedder; secrets?: () => { name: string; value: string }[] } = {}) {
  const folder = mkdtempSync(join(tmpdir(), "tp-mem-"));
  const db = Database.openMemory("space");
  const audit = new MemoryAudit();
  const embedder = new HashingEmbedder();
  const store = new MemoryStore({
    spaceId: "spc_alpha",
    folder,
    db,
    embedder: extra.embedder ?? (() => embedder),
    audit,
    debounceMs: 20,
    ...(extra.secrets ? { secrets: extra.secrets } : {}),
  });
  open.push(store);
  return { folder, db, audit, store };
}

const memoryFile = (name: string, description: string, body: string, pinned = false) =>
  `---\nname: ${name}\ndescription: ${description}\nkind: project\npinned: ${pinned}\n---\n${body}\n`;

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached in time");
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe.skipIf(process.platform === "win32")("what the sandbox can change", () => {
  it("opens the memory folder, a saved memory and MEMORY.md to everyone in the sandbox", async () => {
    const { store, folder } = setup();
    await store.save({ name: "tone", description: "Writing tone", body: "Use plain words." });
    const modeOf = (path: string) => statSync(path).mode & 0o777;
    expect(modeOf(join(folder, "memory"))).toBe(0o777);
    expect(modeOf(join(folder, "memory", "tone.md"))).toBe(0o666);
    expect(modeOf(join(folder, "memory", "MEMORY.md"))).toBe(0o666);
    await store.archive("tone");
    expect(modeOf(join(folder, "memory", "archive"))).toBe(0o777);
  });
});

describe("memory files and the index", () => {
  it("keeps keyword recall available when the embedding engine is unavailable", async () => {
    const embedder = new HashingEmbedder();
    let unavailable = false;
    const { store } = setup({
      embedder: () => ({
        id: embedder.id,
        dimension: embedder.dimension,
        embed: (texts) =>
          unavailable ? Promise.reject(new Error("embedding engine stopped")) : embedder.embed(texts),
      }),
    });
    await store.save({
      name: "deployment-owner",
      description: "Release ownership",
      body: "Priya owns deployment approvals.",
    });
    unavailable = true;
    const hits = await store.search("deployment approvals");
    expect(hits.map((m) => m.name)).toContain("deployment-owner");
  });

  it("saves through the tool path, keeps MEMORY.md in step and indexes", async () => {
    const { store, folder, db } = setup();
    const { memory, created } = await store.save({
      name: "release-checklist-owner",
      description: "Who signs off releases",
      kind: "project",
      body: "Releases are signed off by Priya Shah.",
    });
    expect(created).toBe(true);
    expect(memory.path).toBe("/space/memory/release-checklist-owner.md");
    expect(readFileSync(join(folder, "memory", "MEMORY.md"), "utf8")).toBe(
      "- [release-checklist-owner](release-checklist-owner.md): Who signs off releases\n",
    );
    expect(db.all("select path from memory_vectors")).toHaveLength(1);
    expect(db.all("select path from memory_fts")).toHaveLength(1);
  });

  it("edits with exact text and refuses stale text", async () => {
    const { store } = setup();
    await store.save({ name: "tone", description: "Writing tone", body: "Use plain words." });
    const { memory } = await store.save({ name: "tone", edit: { old: "plain", new: "short" } });
    expect(store.read(memory.name).body).toContain("Use short words.");
    await expect(store.save({ name: "tone", edit: { old: "plain", new: "x" } })).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("rebuilds the index when a file changes on disk, and records it", async () => {
    const { store, folder, audit, db } = setup();
    await store.startWatching();
    // File watchers (FSEvents on macOS) can take a moment to go live.
    await new Promise((r) => setTimeout(r, 200));
    writeFileSync(
      join(folder, "memory", "deploy-window.md"),
      memoryFile("deploy-window", "When we deploy", "Tuesdays after lunch."),
    );
    await until(() => db.all("select 1 from memory_index").length === 1);
    expect(audit.actions()).toContain("memory.saved");

    writeFileSync(
      join(folder, "memory", "deploy-window.md"),
      memoryFile("deploy-window", "When we deploy", "Thursdays instead."),
    );
    await until(
      () =>
        (db.get<{ n: number }>("select count(*) n from memory_fts where body like '%Thursdays%'")?.n ?? 0) ===
        1,
    );
    expect(audit.events.filter((e) => e.action === "memory.saved")).toHaveLength(2);

    const { rmSync } = await import("node:fs");
    rmSync(join(folder, "memory", "deploy-window.md"));
    await until(() => db.all("select 1 from memory_index").length === 0);
    expect(db.all("select 1 from memory_vectors")).toHaveLength(0);
    expect(audit.actions()).toContain("memory.forgotten");
  });

  it("skips files whose content hash is unchanged", async () => {
    const { store, folder } = setup();
    writeFileSync(join(folder, "memory", "a.md"), memoryFile("a", "Alpha", "one"));
    expect((await store.sync()).changed).toEqual(["memory/a.md"]);
    expect((await store.sync()).changed).toEqual([]);
  });

  it("does not audit its own tool writes a second time", async () => {
    const { store, audit } = setup();
    await store.save({ name: "a", description: "Alpha", body: "one" });
    await store.sync();
    expect(audit.actions()).not.toContain("memory.saved");
  });

  it("re-embeds everything when the embedder changes", async () => {
    let id = "hashing-v1";
    const base = new HashingEmbedder();
    const embedder: Embedder = {
      get id() {
        return id;
      },
      dimension: 384,
      embed: (t) => base.embed(t),
    };
    const { store, db } = setup({ embedder: () => embedder });
    await store.save({ name: "a", description: "Alpha", body: "one" });
    db.run("delete from memory_vectors");
    id = "model-two";
    await store.sync();
    expect(db.all("select path from memory_vectors")).toHaveLength(1);
  });
});

describe("memory search", () => {
  async function seeded() {
    const s = setup();
    await s.store.save({
      name: "release-owner",
      description: "Who signs off releases",
      body: "The platform lead signs off every release.",
    });
    await s.store.save({
      name: "lunch-spot",
      description: "Where the team eats",
      body: "Rivera's Kitchen on Fridays.",
    });
    await s.store.save({
      name: "style-guide",
      description: "Writing style for docs",
      body: "Short sentences. No jargon.",
      kind: "preference",
    });
    await s.store.save({
      name: "contact-sheet",
      description: "People to call",
      body: "Sam Rivera, sam@example.org, handles on-call.",
      pinned: true,
    });
    return s;
  }

  it("ranks keyword and meaning matches first", async () => {
    const { store } = await seeded();
    const hits = await store.search("who approves a release", 3);
    expect(hits[0]?.name).toBe("release-owner");
  });

  it("finds by prefix and by body words", async () => {
    const { store } = await seeded();
    expect((await store.search("jargon"))[0]?.name).toBe("style-guide");
    expect((await store.search("kitch"))[0]?.name).toBe("lunch-spot");
  });

  it("puts pinned memories first among matches", async () => {
    const { store } = await seeded();
    const hits = await store.search("sam release team on-call", 4);
    expect(hits[0]?.name).toBe("contact-sheet");
    expect(hits.map((h) => h.name)).toContain("release-owner");
  });

  it("lists the index for an empty query, pinned first", async () => {
    const { store } = await seeded();
    const hits = await store.search("");
    expect(hits[0]?.name).toBe("contact-sheet");
    expect(hits).toHaveLength(4);
  });

  it("returns nothing for unrelated words", async () => {
    const { store } = await seeded();
    expect(await store.search("zzyzx quuxlet")).toEqual([]);
  });
});

describe("secret refusal", () => {
  const secrets = () => [{ name: "BILLING_TOKEN", value: "tok_live_8fj29dk3" }];

  it("refuses key patterns and names the pattern, not the value", async () => {
    const { store } = setup();
    const key = `sk-${"a1B2c3D4".repeat(4)}`;
    const err = await store.save({ name: "k", description: "d", body: `key is ${key}` }).catch((e) => e);
    expect(err).toMatchObject({ code: "invalid_input" });
    expect(err.message).toContain("sk-");
    expect(err.message).not.toContain(key);
    expect(store.list()).toHaveLength(0);
  });

  it.each([
    ["a GitHub token", `ghp_${"x".repeat(30)}`],
    ["an AWS key", "AKIAABCDEFGHIJKLMNOP"],
    ["a private key", "-----BEGIN RSA PRIVATE KEY-----\nabc"],
  ])("refuses %s", async (_n, text) => {
    const { store } = setup();
    await expect(store.save({ name: "k", description: "d", body: text })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("refuses the space's own secret values", async () => {
    const { store } = setup({ secrets });
    const err = await store
      .save({ name: "k", description: "d", body: "use tok_live_8fj29dk3 for billing" })
      .catch((e) => e);
    expect(err.message).toContain("BILLING_TOKEN");
    expect(err.message).not.toContain("tok_live_8fj29dk3");
  });

  it("quarantines a hand-written file that contains a secret", async () => {
    const { store, folder, db, audit } = setup({ secrets });
    writeFileSync(join(folder, "memory", "oops.md"), memoryFile("oops", "Oops", "token tok_live_8fj29dk3"));
    const report = await store.sync();
    expect(report.quarantined).toEqual(["memory/oops.md"]);
    expect(readdirSync(join(folder, "memory"))).not.toContain("oops.md");
    expect(readdirSync(join(folder, ".system", "quarantine"))).toHaveLength(1);
    expect(db.all("select 1 from memory_index")).toHaveLength(0);
    expect(audit.events[0]).toMatchObject({ action: "memory.saved", outcome: "failure" });
    expect(JSON.stringify(audit.events)).not.toContain("tok_live_8fj29dk3");
  });
});

describe("the curator", () => {
  it("does nothing without a background model", async () => {
    const { store } = setup();
    const curator = new Curator({ memory: store, model: () => undefined });
    expect(await curator.capture("Sam: we deploy on Tuesdays")).toEqual({ saved: [], skipped: [] });
    expect(store.list()).toHaveLength(0);
  });

  it("saves proposals, updates by name, and drops secrets", async () => {
    const { store } = setup({ secrets: () => [{ name: "T", value: "tok_live_8fj29dk3" }] });
    let prompt = "";
    const reply = JSON.stringify({
      memories: [
        { name: "deploy-day", description: "When we deploy", kind: "project", body: "Tuesdays." },
        { name: "billing", description: "Billing", kind: "reference", body: "token tok_live_8fj29dk3" },
        { name: "Bad Name", description: "x", body: "y" },
      ],
    });
    const saved: string[] = [];
    const curator = new Curator({
      memory: store,
      secrets: () => [{ name: "T", value: "tok_live_8fj29dk3" }],
      model: () => ({
        complete: async (p) => {
          prompt = p;
          return `Here you go:\n\`\`\`json\n${reply}\n\`\`\``;
        },
      }),
      onSaved: (n) => saved.push(n),
    });
    const result = await curator.capture("transcript with tok_live_8fj29dk3 inside");
    expect(prompt).not.toContain("tok_live_8fj29dk3");
    expect(result.saved).toEqual(["deploy-day"]);
    expect(result.skipped.map((s) => s.name)).toEqual(["billing"]);
    expect(saved).toEqual(["deploy-day"]);
    expect(await curator.capture("again")).toMatchObject({ saved: ["deploy-day"] });
    expect(store.list()).toHaveLength(1);
  });

  it("treats a malformed reply as nothing to save", async () => {
    const { store } = setup();
    const curator = new Curator({ memory: store, model: () => ({ complete: async () => "no json here" }) });
    expect((await curator.capture("t")).saved).toEqual([]);
  });

  it("is off when the space switched it off", async () => {
    const { store } = setup();
    const curator = new Curator({
      memory: store,
      enabled: () => false,
      model: () => ({ complete: async () => '{"memories":[{"name":"a","description":"d","body":"b"}]}' }),
    });
    expect((await curator.capture("t")).saved).toEqual([]);
  });
});
