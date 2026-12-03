import { existsSync } from "node:fs";
import { join } from "node:path";
import { newId } from "@turnpanel/api";
import { JobEventStore } from "../jobs/event-store.js";
import { chatToEvents, isConversationMessage } from "./chat-events.js";
import type { Ctx } from "./context.js";
import { copyFileTo, fileSize } from "./context.js";
import { conversationFiles, readChat, type V1Chat } from "./v1-read.js";

/**
 * Conversations become jobs (docs/specs/v1-migration.md, "Jobs"): TurnPanel's own agent's chats as `pi`
 * jobs, a coding tool's as jobs for that tool, with transcripts as job events. Each job is made in one
 * transaction, so a crash leaves a whole job or none.
 */

const HARNESS_FOR_ENGINE: Record<string, string> = {
  "claude-code": "claude-code",
  codex: "codex",
  opencode: "opencode",
  cursor: "cursor",
  grok: "grok",
};

export async function jobsStep(ctx: Ctx): Promise<void> {
  const { deps, journal, v1 } = ctx;
  const people = (v1UserId: string | undefined): string =>
    (v1UserId ? journal.id("people", v1UserId) : undefined) ?? ctx.ownerId;

  const work = v1.spaces.map((s) => ({ s, files: conversationFiles(s) }));
  ctx.total(work.reduce((n, w) => n + w.files.length, 0));
  let imported = 0;
  let messages = 0;

  for (const { s, files } of work) {
    const spaceId = ctx.spaceId(s.key);
    if (!spaceId) {
      for (const _ of files) await ctx.unit();
      continue;
    }
    const handle = deps.space(spaceId);
    const engines = new Set<string>();
    let clockAt = 0;
    const events = new JobEventStore(handle.db, spaceId, deps.hub, () => new Date(clockAt));
    const chats: V1Chat[] = [];
    for (const file of files) {
      const chat = readChat(file, s);
      if (chat) chats.push(chat);
      else
        journal.skip(
          `Conversation ${file}`,
          "The file couldn't be read as a conversation, so it was left out.",
        );
    }
    // Parents first, so a helper chat can point at its parent job.
    chats.sort(
      (a, b) =>
        Number(Boolean(a.subChatOf)) - Number(Boolean(b.subChatOf)) || a.createdAt.localeCompare(b.createdAt),
    );

    for (const chat of chats) {
      const key = `${s.key}/${chat.id}`;
      let jobId = journal.id("jobs", key);
      if (!jobId) {
        jobId = newId("job");
        journal.setId("jobs", key, jobId);
      }
      const done = handle.db.get<{ last_seq: number }>("select last_seq from jobs where id = ?", [jobId]);
      if (!done) {
        const owner = people(chat.messages.find((m) => m.role === "user")?.senderUserId);
        const harness = chat.engine ? (HARNESS_FOR_ENGINE[chat.engine] ?? chat.engine) : "pi";
        if (chat.engine) engines.add(harness);
        const model = chat.engine ? (chat.engineModel ?? undefined) : (chat.model ?? undefined);
        const mapping = chatToEvents(chat, {
          harness,
          model,
          ownerPersonId: owner,
          personFor: people,
          attachmentPath: (messageId, name) =>
            `/space/.jobs/${jobId}/attachments/${messageId}-${name.replace(/[^A-Za-z0-9._-]/g, "_")}`,
          bytesOf: (p) => fileSize(p),
        });
        const parent = chat.subChatOf ? journal.id("jobs", `${s.key}/${chat.subChatOf}`) : undefined;
        handle.db.transaction(() => {
          handle.db.run(
            `insert into jobs (id, title, title_source, harness, model, owner_id, created_by, status, parent_job_id, workdir, permission_mode, archived_at, created_at, updated_at)
             values (?, ?, 'manual', ?, ?, ?, ?, 'idle', ?, '/work', null, ?, ?, ?)`,
            [
              jobId,
              chat.title.slice(0, 200),
              harness,
              model ?? null,
              owner,
              JSON.stringify({ type: "person", id: owner }),
              parent ?? null,
              chat.archivedAt,
              chat.createdAt,
              chat.updatedAt,
            ],
          );
          for (const e of mapping.events) {
            clockAt = Date.parse(e.at) || Date.parse(chat.createdAt) || 0;
            events.append(jobId as string, [e.draft]);
          }
          handle.db.run("update jobs set updated_at = ? where id = ?", [chat.updatedAt, jobId]);
        });
        // Attachments: the files the messages carried, into the job's attachments folder.
        for (const a of mapping.attachments) {
          if (existsSync(a.v1Path)) {
            copyFileTo(
              a.v1Path,
              join(
                handle.folder,
                ".jobs",
                jobId,
                "attachments",
                `${a.messageId}-${a.name.replace(/[^A-Za-z0-9._-]/g, "_")}`,
              ),
              handle.folder,
            );
          }
        }
        messages += chat.messages.filter(isConversationMessage).length;
      }
      imported += 1;
      if (chat.pinned)
        journal.skip(
          `Pinned state of "${chat.title}"`,
          "v2 jobs have no pin; the job is in the space's list as usual.",
        );
      await ctx.unit(chat.title);
    }
    if (engines.size > 0) {
      journal.attend({
        kind: "harness_sign_in",
        spaceId,
        spaceName: s.name,
        title: `Sign in to ${[...engines].join(", ")} in ${s.name}`,
        detail: `Conversations here used ${[...engines].join(", ")}. Their transcripts are kept, but the tools' own sessions can't move into a space VM: install each tool from the space's Tools page and sign in there.`,
      });
    }
  }
  journal.moved("conversations", imported);
  journal.moved("messages", messages);
}
