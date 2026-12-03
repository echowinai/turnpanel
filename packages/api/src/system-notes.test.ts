import { describe, expect, it } from "vitest";
import { parseJobEventDraft } from "./job-events.js";
import { injectSystemNote, readSystemNote, systemNoteDraft } from "./system-notes.js";

describe("system notes", () => {
  it.each([
    "github.changed",
    "account.switched",
    "helper.finished",
    "usage.resumed",
    "permission.changed",
    "space.restarted",
  ])("round trips %s with a stable identity", (kind) => {
    const note = {
      noteId: "note_1",
      kind,
      summary: "Status updated",
      agentText: "Continue pending work.\nCheck tools first.",
    };
    expect(readSystemNote(injectSystemNote(note))).toEqual(note);
    expect(parseJobEventDraft({ kind: "system.note", data: note })).toEqual({
      kind: "system.note",
      data: note,
      turnId: undefined,
    });
    expect(
      systemNoteDraft({
        kind: "message.user",
        data: { messageId: "echo", text: injectSystemNote(note), attachments: [] },
      }),
    ).toMatchObject({ kind: "system.note", data: note });
  });
  it("recognises old whole system injections without swallowing quoted or mixed person text", () => {
    expect(
      readSystemNote("[System: GitHub connection changed. Check github_status; continue.]", "old"),
    ).toMatchObject({ noteId: "old", kind: "github.changed" });
    expect(readSystemNote("Please explain [System: GitHub connection changed.]")).toBeUndefined();
    expect(readSystemNote("[System: hello]\nWhat does this mean?")).toBeUndefined();
    expect(readSystemNote("[System: hello]\nWhat is [this]")).toBeUndefined();
    expect(readSystemNote("[System: GitHub connection changed.]\nWhat is [this]")).toBeUndefined();
    expect(readSystemNote('<turnpanel-system-note id="broken">hello')).toBeUndefined();
  });
});

it.each([
  ["[System: Account switched. Continue work.]", "account.switched"],
  ["[System: Permission mode changed. Continue work.]", "permission.changed"],
  ["[System: Usage resumed. Continue work.]", "usage.resumed"],
  ["[System: Space restarted. Continue work.]", "space.restarted"],
])("classifies legacy status %s", (text, kind) => {
  expect(readSystemNote(text)).toMatchObject({ kind });
});
