import type { JobEvent, JobEventData, JobEventDraft } from "./job-events.js";

export type SystemNote = JobEventData<"system.note">;
const MARKER =
  /^<turnpanel-system-note id="([a-zA-Z0-9_-]+)" kind="([a-zA-Z0-9_.-]+)" summary="([^"<>\n]+)">\n([\s\S]*)\n<\/turnpanel-system-note>$/;

/** A durable identity travels through text-only harnesses and their transcript echoes. */
export function injectSystemNote(note: SystemNote): string {
  return `<turnpanel-system-note id="${note.noteId}" kind="${note.kind}" summary="${note.summary.replace(/["<>\n]/g, " ")}">\n${note.agentText}\n</turnpanel-system-note>`;
}

/** Legacy recognition is confined to whole injected turns, never substrings of a person's message. */
export function readSystemNote(text: string, fallbackId = "legacy"): SystemNote | undefined {
  const marker = MARKER.exec(text);
  if (marker?.[1] && marker[2] && marker[3] && marker[4] !== undefined)
    return { noteId: marker[1], kind: marker[2], summary: marker[3], agentText: marker[4] };
  let kind: string;
  let summary: string;
  if (text.startsWith("[System: helper status]")) {
    kind = "helper.reported";
    summary = "Helpers reported back";
  } else if (/^\[System: GitHub connection changed\.[^\]\n]*\]$/.test(text)) {
    kind = "github.changed";
    summary = "GitHub connection updated";
  } else if (text.startsWith("Your last turn was cut off because the account ran out of usage,")) {
    kind = "usage.resumed";
    summary = "Resumed after a usage limit";
  } else if (text.startsWith("TurnPanel restarted while you were working on this,")) {
    kind = "space.restarted";
    summary = "Resumed after a restart";
  } else if (text.startsWith("[TurnPanel system note] ")) {
    kind = "usage.warning";
    summary = text.slice("[TurnPanel system note] ".length);
  } else if (
    /^\[System: (?:Account switched|Switched account|Permission mode changed|Usage resumed|Space restarted)[^\]\n]*\]$/.test(
      text,
    )
  ) {
    const body = text.slice(9, -1).toLowerCase();
    if (/permission.*mode/.test(body)) {
      kind = "permission.changed";
      summary = "Permission mode updated";
    } else if (/account.*switch|switch.*account/.test(body)) {
      kind = "account.switched";
      summary = "Account switched";
    } else if (/usage|limit|resum/.test(body)) {
      kind = "usage.resumed";
      summary = "Agent work resumed";
    } else if (/restart|automation/.test(body)) {
      kind = "space.restarted";
      summary = "Agent work restarted";
    } else {
      kind = "system.updated";
      summary = "Agent status updated";
    }
  } else return undefined;
  return { noteId: fallbackId, kind, summary, agentText: text };
}

/** One normalization boundary for storage, old transcripts, search and display. */
export function systemNoteDraft(draft: JobEventDraft): JobEventDraft {
  if (draft.kind !== "message.user" && draft.kind !== "steer.user") return draft;
  const note = readSystemNote(draft.data.text, draft.data.messageId);
  return note
    ? {
        kind: "system.note",
        turnId: draft.turnId,
        data: {
          ...note,
          ...(draft.turnId
            ? {
                messageId: draft.data.messageId,
                input: draft.kind === "message.user" ? ("turn" as const) : ("steer" as const),
              }
            : {}),
        },
      }
    : draft;
}

/** User-input ordinals belong to the harness, including synthetic system turns, never context-only notes. */
export function harnessInputId(event: JobEvent): string | undefined {
  if (event.kind === "message.user" || event.kind === "steer.user") return event.data.messageId;
  if (
    event.kind === "system.note" &&
    event.turnId &&
    (event.data.input === "turn" || event.data.input === "steer")
  )
    return event.data.messageId ?? event.data.noteId;
  return undefined;
}

export function isHarnessTurnInput(event: JobEvent): boolean {
  return (
    event.kind === "message.user" ||
    (event.kind === "system.note" && event.data.input === "turn" && Boolean(event.turnId))
  );
}
