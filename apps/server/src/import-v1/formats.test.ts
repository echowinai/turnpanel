import { createCipheriv } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chatToEvents } from "./chat-events.js";
import { detectV1Layout, v1AppDataDir } from "./paths.js";
import { mapSchedule, programNameFor, slugFor } from "./schedules-map.js";
import type { V1Chat, V1Schedule } from "./v1-read.js";
import { decodeV1Secret, osKeySource } from "./v1-secrets.js";

const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const aes = (plain: string, key = KEY) => {
  const iv = Buffer.alloc(12, 7);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `aes:${Buffer.concat([iv, c.getAuthTag(), body]).toString("base64")}`;
};

describe("where v1 keeps its data", () => {
  it("names the application data folder per platform", () => {
    expect(v1AppDataDir({ platform: "darwin", home: "/Users/sam" })).toBe(
      join("/Users/sam/Library/Application Support/TurnPanel"),
    );
    expect(
      v1AppDataDir({
        platform: "win32",
        home: "C:\\Users\\sam",
        appData: "C:\\Users\\sam\\AppData\\Roaming",
      }),
    ).toMatch(/TurnPanel$/);
    expect(v1AppDataDir({ platform: "linux", home: "/home/sam" })).toBe(join("/home/sam/.config/TurnPanel"));
    expect(v1AppDataDir({ platform: "linux", home: "/home/sam", xdgConfigHome: "/cfg" })).toBe(
      join("/cfg/TurnPanel"),
    );
    expect(v1AppDataDir({ platform: "linux", home: "/srv", appDataOverride: "/var/lib/turnpanel-v1" })).toBe(
      "/var/lib/turnpanel-v1",
    );
  });

  describe("on disk", () => {
    let dir = "";
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("finds nothing in an empty home", () => {
      dir = mkdtempSync(join(tmpdir(), "tp-detect-"));
      expect(detectV1Layout({ platform: "linux", home: dir })).toBeNull();
    });

    it("finds a headless install by its configured data path, with no agents tree", () => {
      dir = mkdtempSync(join(tmpdir(), "tp-detect-"));
      const data = join(dir, "svc");
      mkdirSync(data);
      writeFileSync(join(data, "users.json"), "{}");
      const layout = detectV1Layout({ platform: "linux", home: dir, appDataOverride: data });
      expect(layout?.appData).toBe(data);
      expect(layout?.folders).toEqual([data]);
    });

    it("finds the agents tree alone, and honours a moved agents root", () => {
      dir = mkdtempSync(join(tmpdir(), "tp-detect-"));
      mkdirSync(join(dir, ".turnpanel", "agents"), { recursive: true });
      expect(detectV1Layout({ platform: "linux", home: dir })?.locations.map((l) => l.profileId)).toEqual([
        "default",
      ]);
      const moved = join(dir, "elsewhere");
      mkdirSync(moved);
      expect(
        detectV1Layout({ platform: "linux", home: dir, agentsRootOverride: moved })?.locations[0]?.agentsRoot,
      ).toBe(moved);
    });
  });
});

describe("v1's secret encoding", () => {
  const source = { key: () => KEY };
  it("opens aes, plain and bare values", () => {
    expect(decodeV1Secret(aes("sk-example"), source)).toEqual({ ok: true, value: "sk-example" });
    expect(decodeV1Secret(`plain:${Buffer.from("hello").toString("base64")}`, source)).toEqual({
      ok: true,
      value: "hello",
    });
    expect(decodeV1Secret("bare-value", source)).toEqual({ ok: true, value: "bare-value" });
  });

  it("says why it can't open one, and never guesses", () => {
    const wrong = decodeV1Secret(aes("x", Buffer.alloc(32, 9)), source);
    expect(wrong).toMatchObject({ ok: false });
    expect((wrong as { reason: string }).reason).toContain("different key");
    expect(decodeV1Secret(aes("x"), { key: () => null })).toMatchObject({ ok: false });
    expect(decodeV1Secret("enc:AAAA", source)).toMatchObject({ ok: false });
    expect(decodeV1Secret("aes:AAAA", source)).toMatchObject({ ok: false });
  });

  it("reads the key from a systemd credential, the secret-key file, or the macOS keychain", () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-key-"));
    try {
      expect(osKeySource({ platform: "linux", appData: dir }).key()).toBeNull();
      writeFileSync(join(dir, "secret-key"), `${KEY.toString("hex")}\n`);
      expect(osKeySource({ platform: "linux", appData: dir }).key()).toEqual(KEY);
      const cred = mkdtempSync(join(tmpdir(), "tp-cred-"));
      writeFileSync(join(cred, "turnpanel-secret-key"), KEY);
      expect(osKeySource({ platform: "linux", appData: null, credentialsDirectory: cred }).key()).toEqual(
        KEY,
      );
      rmSync(cred, { recursive: true, force: true });
      expect(osKeySource({ platform: "darwin", appData: null, readKeychain: () => KEY }).key()).toEqual(KEY);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("schedules", () => {
  const base: V1Schedule = {
    id: "s1",
    name: "Weekly review",
    message: "Review the week.",
    status: "active",
    kind: "agent",
    scriptId: null,
    scriptArgs: [],
    agentId: null,
    intervalMs: null,
    recurrence: null,
    triggerKind: "time",
    modelId: null,
    createdByUserId: null,
    nextRunAt: null,
    webhook: false,
  };
  const map = (o: Partial<V1Schedule>, model?: string) =>
    mapSchedule({ ...base, ...o }, { runAs: "abcd2345", model });

  it("writes a weekly clock rule as cron with its time zone", () => {
    const m = map({
      recurrence: {
        timezone: "Europe/Dublin",
        time: "08:05",
        repeat: "weekly",
        daysOfWeek: [1, 3],
        date: null,
      },
    });
    expect(m.definition.trigger).toEqual({ schedule: "5 8 * * 1,3", timezone: "Europe/Dublin" });
    expect(m.definition.run.as).toBe("abcd2345");
    expect(m.note).toBeNull();
  });

  it("writes an interval in the largest whole unit", () => {
    expect(map({ intervalMs: 90 * 60_000 }).definition.trigger).toEqual({ every: "90m" });
    expect(map({ intervalMs: 6 * 3_600_000 }).definition.trigger).toEqual({ every: "6h" });
    expect(map({ intervalMs: 2 * 86_400_000 }).definition.trigger).toEqual({ every: "2d" });
  });

  it("turns a script run into a program run and an agent run into a pi job", () => {
    expect(map({ kind: "script", scriptId: "word count", scriptArgs: ["-a"] }).definition.action).toEqual({
      type: "program",
      program: "word-count",
      args: ["-a"],
    });
    expect(map({}, "local/tiny").definition.action).toMatchObject({
      type: "job",
      harness: "pi",
      model: "local/tiny",
      instruction: "Review the week.",
    });
  });

  it("switches off what v2 can't trigger, and says so", () => {
    for (const triggerKind of ["startup", "state-changed", "run-settled", "app-event"]) {
      const m = map({ triggerKind });
      expect(m.definition.enabled).toBe(false);
      expect(m.definition.trigger).toBeUndefined();
      expect(m.needsReview).toBe(true);
    }
    expect(map({}).needsReview).toBe(true);
    expect(map({ triggerKind: "webhook" }).definition.trigger).toEqual({ webhook: true });
  });

  it("keeps a paused schedule paused and makes plain names", () => {
    expect(map({ status: "paused", intervalMs: 3_600_000 }).definition.enabled).toBe(false);
    expect(slugFor("Tax reminder!", "x")).toBe("tax-reminder");
    expect(slugFor("!!!", "schedule-ab")).toBe("schedule-ab");
    expect(programNameFor("my script.v2")).toBe("my-script.v2");
  });
});

describe("a conversation as job events", () => {
  const chat: V1Chat = {
    id: "c1",
    file: "c1.json",
    spaceKey: "default:root",
    title: "Hello",
    createdAt: "2026-01-01T10:00:00.000Z",
    updatedAt: "2026-01-01T10:05:00.000Z",
    archivedAt: null,
    pinned: false,
    engine: null,
    engineModel: null,
    model: null,
    subChatOf: null,
    messages: [
      {
        id: "a",
        role: "user",
        content: "Hi",
        createdAt: "2026-01-01T10:00:00.000Z",
        kind: undefined,
        attachments: [],
        trace: [],
        senderUserId: undefined,
      },
      {
        id: "b",
        role: "assistant",
        content: "Hello, Sam.",
        createdAt: "2026-01-01T10:01:00.000Z",
        kind: undefined,
        attachments: [],
        trace: [
          {
            id: "t",
            tool: "web_search",
            args: { query: "weather" },
            status: "error",
            resultSummary: "offline",
          },
        ],
        senderUserId: undefined,
      },
      {
        id: "c",
        role: "assistant",
        content: "Anything else?",
        createdAt: "2026-01-01T10:02:00.000Z",
        kind: undefined,
        attachments: [],
        trace: [],
        senderUserId: undefined,
      },
    ],
  };
  const map = chatToEvents(chat, {
    harness: "pi",
    model: undefined,
    ownerPersonId: "usr_a",
    personFor: () => "usr_a",
    attachmentPath: () => "/x",
    bytesOf: () => 0,
  });

  it("opens a turn per user message and closes it with the reply", () => {
    expect(map.events.map((e) => e.draft.kind)).toEqual([
      "job.created",
      "turn.started",
      "message.user",
      "tool.started",
      "tool.ended",
      "message.assistant",
      "turn.ended",
      "turn.started",
      "message.assistant",
      "turn.ended",
      "notice",
      "job.status",
    ]);
  });

  it("maps the trace to tool events with their outcome, and keeps message times", () => {
    const ended = map.events.find((e) => e.draft.kind === "tool.ended");
    expect(ended?.draft).toMatchObject({ data: { callId: "t", status: "error", summary: "offline" } });
    expect(map.events.find((e) => e.draft.kind === "tool.started")?.draft).toMatchObject({
      data: { category: "fetch", title: "weather" },
    });
    expect(map.events[2]?.at).toBe("2026-01-01T10:00:00.000Z");
    expect(map.events[5]?.at).toBe("2026-01-01T10:01:00.000Z");
  });
});

describe("reasoning in a v1 reply", () => {
  const reply = "<think>Check the notes.</think><think>Now the owners.</think>Priya owns wave 1.";
  const second = reply.indexOf("<think>Now");
  const chat: V1Chat = {
    id: "c2",
    file: "c2.json",
    spaceKey: "default:root",
    title: "Owners",
    createdAt: "2026-01-01T10:00:00.000Z",
    updatedAt: "2026-01-01T10:05:00.000Z",
    archivedAt: null,
    pinned: false,
    engine: null,
    engineModel: null,
    model: null,
    subChatOf: null,
    messages: [
      {
        id: "a",
        role: "user",
        content: "Who owns wave 1?",
        createdAt: "2026-01-01T10:00:00.000Z",
        kind: undefined,
        attachments: [],
        trace: [],
        senderUserId: undefined,
      },
      {
        id: "b",
        role: "assistant",
        content: reply,
        createdAt: "2026-01-01T10:01:00.000Z",
        kind: undefined,
        attachments: [],
        trace: [
          { id: "t1", tool: "file", args: { action: "read", path: "notes.md" }, status: "done", at: 0 },
          { id: "t2", tool: "file", args: { action: "read", path: "owners.md" }, status: "done", at: second },
        ],
        senderUserId: undefined,
      },
    ],
  };
  const map = chatToEvents(chat, {
    harness: "pi",
    model: undefined,
    ownerPersonId: "usr_a",
    personFor: () => "usr_a",
    attachmentPath: () => "/x",
    bytesOf: () => 0,
  });

  it("becomes thinking events among the calls where it was written, and the reply without it", () => {
    const body = map.events
      .map((e) => e.draft)
      .filter((d) => d.kind === "tool.started" || d.kind === "thinking" || d.kind === "message.assistant")
      .map((d) =>
        d.kind === "tool.started"
          ? `tool ${d.data.callId} ${d.data.category}`
          : d.kind === "thinking"
            ? `think ${d.data.text}`
            : `reply ${d.data.text}`,
      );
    expect(body).toEqual([
      "tool t1 read",
      "think Check the notes.",
      "tool t2 read",
      "think Now the owners.",
      "reply Priya owns wave 1.",
    ]);
  });
});
