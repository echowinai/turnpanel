import { type JobEventDraft, newId, splitReasoning } from "@turnpanel/api";
import type { V1Chat, V1Message } from "./v1-read.js";

/**
 * A v1 conversation as job events (docs/specs/job-events.md). Each user message opens a turn, the
 * assistant's tool trace becomes `tool.*` events, the reasoning v1 kept inline in the reply (`<think>`) becomes
 * `thinking` events placed among the calls where it was written, and the reply closes the turn. v1 kept no
 * per-event times, so an event takes its message's time.
 */

export interface TimedDraft {
  at: string;
  draft: JobEventDraft;
}

type Category =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "fetch"
  | "browser"
  | "think"
  | "turnpanel"
  | "other";

const CATEGORY: Record<string, Category> = {
  run_command: "execute",
  bg_check: "execute",
  bg_kill: "execute",
  cmd_input: "execute",
  file: "edit",
  read_document: "read",
  search_document: "search",
  conversation_search: "search",
  tool_search: "search",
  web_search: "fetch",
  image_search: "fetch",
  fetch_webpage: "fetch",
  browser: "browser",
  todo: "think",
  advisor: "think",
  plan: "think",
  memory: "turnpanel",
  skill: "turnpanel",
  schedule: "turnpanel",
  notification: "turnpanel",
  script: "turnpanel",
  mcp: "other",
};

const OUTPUT_CAP = 20_000;

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  csv: "text/csv",
};

function mimeOf(name: string): string {
  return MIME[name.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
}

function titleOf(tool: string, args: Record<string, unknown>): string {
  for (const k of ["command", "path", "file", "url", "query", "name", "title", "action"]) {
    const v = args[k];
    if (typeof v === "string" && v) return v.length > 200 ? `${v.slice(0, 197)}...` : v;
  }
  return tool.replace(/_/g, " ");
}

/** v1's `file` tool did everything with files; its action says which kind of work a call was. */
function categoryOf(tool: string, args: Record<string, unknown>): Category {
  if (tool === "file") {
    const action = typeof args.action === "string" ? args.action : "";
    if (action === "read" || action === "list" || action === "stat") return "read";
    if (action === "delete") return "delete";
    if (action === "move" || action === "rename") return "move";
  }
  return CATEGORY[tool] ?? "other";
}

/**
 * The reply's events in the order they happened: each call and each reasoning block at the offset v1 stamped
 * in the reply's text (calls first on a tie), then the reply itself without its reasoning.
 */
function assistantEvents(m: V1Message, at: string, turnId: string, messageId: string): TimedDraft[] {
  const offsetOf = (t: Record<string, unknown>) => (typeof t.at === "number" && t.at >= 0 ? t.at : 0);
  const split = splitReasoning(
    m.content,
    m.trace.map((t) => offsetOf(t)),
  );
  const blocks = split.live ? [...split.closed, split.live] : split.closed;
  const timeline = [
    ...m.trace.map((t) => ({ at: offsetOf(t), tie: 0, drafts: toolEvents([t], at, turnId) })),
    ...blocks
      .filter((b) => b.text.trim())
      .map((b) => ({
        at: b.at,
        tie: 1,
        drafts: [
          {
            at,
            draft: {
              kind: "thinking" as const,
              turnId,
              data: { messageId: newId("message"), text: b.text.trim() },
            },
          },
        ],
      })),
  ].sort((a, b) => a.at - b.at || a.tie - b.tie);
  return [
    ...timeline.flatMap((x) => x.drafts),
    {
      at,
      draft: { kind: "message.assistant", turnId, data: { messageId, text: split.visible.trim() } },
    },
  ];
}

function toolEvents(trace: V1Message["trace"], at: string, turnId: string): TimedDraft[] {
  const out: TimedDraft[] = [];
  for (const t of trace) {
    const tool = typeof t.tool === "string" ? t.tool : "tool";
    const args =
      typeof t.args === "object" && t.args !== null && !Array.isArray(t.args)
        ? (t.args as Record<string, unknown>)
        : {};
    const callId = typeof t.id === "string" && t.id ? t.id : newId("message");
    out.push({
      at,
      draft: {
        kind: "tool.started",
        turnId,
        data: {
          callId,
          name: tool,
          title: titleOf(tool, args),
          category: categoryOf(tool, args),
          input: args,
        },
      },
    });
    if (typeof t.detail === "string" && t.detail) {
      out.push({
        at,
        draft: {
          kind: "tool.output",
          turnId,
          data: {
            callId,
            text:
              t.detail.length > OUTPUT_CAP
                ? `${t.detail.slice(0, OUTPUT_CAP)}\n[output cut when imported]`
                : t.detail,
          },
        },
      });
    }
    const status = t.status === "error" ? "error" : t.status === "done" ? "ok" : "cancelled";
    out.push({
      at,
      draft: {
        kind: "tool.ended",
        turnId,
        data: {
          callId,
          status,
          ...(typeof t.resultSummary === "string" && t.resultSummary ? { summary: t.resultSummary } : {}),
        },
      },
    });
  }
  return out;
}

export interface ChatMapping {
  events: TimedDraft[];
  /** Where each attachment of a message was, so the importer can copy the files. */
  attachments: { messageId: string; name: string; v1Path: string }[];
}

export function chatToEvents(
  chat: V1Chat,
  o: {
    harness: string;
    model: string | undefined;
    ownerPersonId: string;
    personFor(v1UserId: string | undefined): string;
    attachmentPath(messageId: string, name: string): string;
    bytesOf(v1Path: string): number;
  },
): ChatMapping {
  const events: TimedDraft[] = [];
  const attachments: ChatMapping["attachments"] = [];
  const person = (id: string) => ({ type: "person" as const, id });
  events.push({
    at: chat.createdAt,
    draft: {
      kind: "job.created",
      data: {
        harness: o.harness,
        ...(o.model ? { model: o.model } : {}),
        createdBy: person(o.ownerPersonId),
        title: chat.title,
      },
    },
  });
  let turnId: string | undefined;
  let last = chat.createdAt;
  const close = (at: string) => {
    if (turnId) events.push({ at, draft: { kind: "turn.ended", turnId, data: { outcome: "done" } } });
    turnId = undefined;
  };
  const open = (at: string, by: string, messageId: string) => {
    turnId = newId("turn");
    events.push({ at, draft: { kind: "turn.started", turnId, data: { by: person(by), messageId } } });
  };
  for (const m of chat.messages) {
    const at = m.createdAt ?? last;
    last = at;
    const messageId = newId("message");
    if (!isConversationMessage(m)) {
      // Compaction summaries, kick-off prompts and notices are records, not turns.
      events.push({
        at,
        draft: {
          kind: "notice",
          ...(turnId ? { turnId } : {}),
          data: {
            level: "info",
            code: `v1_${m.kind ?? "system"}`,
            text: m.content.slice(0, 4000) || "A system note from v1.",
          },
        },
      });
      continue;
    }
    if (m.role === "user") {
      close(at);
      const by = o.personFor(m.senderUserId);
      open(at, by, messageId);
      const files = m.attachments.map((a) => {
        attachments.push({ messageId, name: a.name, v1Path: a.path });
        return {
          name: a.name,
          mime: mimeOf(a.name),
          bytes: o.bytesOf(a.path),
          path: o.attachmentPath(messageId, a.name),
        };
      });
      events.push({
        at,
        draft: {
          kind: "message.user",
          ...(turnId ? { turnId } : {}),
          data: { messageId, text: m.content, attachments: files },
        },
      });
      continue;
    }
    if (!turnId) open(at, o.ownerPersonId, messageId);
    if (turnId) events.push(...assistantEvents(m, at, turnId, messageId));
    close(at);
  }
  close(last);
  events.push({
    at: chat.updatedAt,
    draft: {
      kind: "notice",
      data: {
        level: "info",
        code: "imported_from_v1",
        text: "Imported from TurnPanel v1. This conversation is kept as it was; sending a message continues it from its last messages.",
      },
    },
  });
  events.push({
    at: chat.updatedAt,
    draft: { kind: "job.status", data: { status: "idle", reason: "Imported from v1" } },
  });
  return { events, attachments };
}

/**
 * Whether a v1 message becomes a message event (rather than a notice): what the
 * jobs step counts and what verification expects, decided in one place.
 * "continue" messages are the conversation picking up after a pause.
 */
export function isConversationMessage(m: { role: string; kind?: string | undefined }): boolean {
  return m.role !== "system" && (!m.kind || m.kind === "continue");
}
