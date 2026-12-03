/** Real system-note rows and transcript grouping, with fictional deterministic events. */
import "../src/index.css";
import "@fontsource/bricolage-grotesque/600.css";
import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import type { JobEvent } from "@turnpanel/api";
import { createRoot } from "react-dom/client";
import { SystemNoteRow } from "../src/jobs/SystemNoteRow";
import { TranscriptStore } from "../src/jobs/transcript";

const store = new TranscriptStore();
const notes = [
  {
    noteId: "n1",
    kind: "github.changed",
    summary: "GitHub connection updated",
    agentText:
      "Check github_status; the next git/gh command uses the current connection. Continue pending GitHub work when access is available.",
  },
  {
    noteId: "n2",
    kind: "github.changed",
    summary: "GitHub connection updated",
    agentText: "Check github_status; continue pending work.",
  },
  {
    noteId: "n3",
    kind: "account.switched",
    summary: "Switched to account B after a usage limit",
    agentText: "Continue from where you left off; check the last tool call before repeating it.",
  },
  {
    noteId: "n4",
    kind: "helper.finished",
    summary: "Helper ‘Research billing’ finished",
    agentText: "Invoices are due in 30 days.",
  },
  {
    noteId: "n5",
    kind: "usage.resumed",
    summary: "Resumed after a usage limit",
    agentText: "Resume existing sub-agents before continuing your own work.",
  },
  {
    noteId: "n6",
    kind: "permission.changed",
    summary: "Permission mode changed to Ask first",
    agentText: "Ask before making changes.",
  },
];
store.apply(
  notes.map(
    (data, i) =>
      ({
        id: `evt_${i}`,
        jobId: "job_demo",
        spaceId: "spc_demo",
        seq: i + 1,
        at: `2026-11-14T10:0${i}:00.000Z`,
        ...(data.kind === "account.switched"
          ? { kind: "notice", data: { code: "account_switched", level: "info", text: data.summary } }
          : data.kind === "permission.changed"
            ? {
                kind: "job.permission_mode",
                data: {
                  to: "ask",
                  label: "Ask first",
                  by: { type: "person", id: "usr_sam" },
                  applies: "now",
                },
              }
            : { kind: "system.note", data }),
      }) as JobEvent,
  ),
);
const root = document.getElementById("root");
if (!root) throw new Error("Missing review root");
createRoot(root).render(
  <main className="min-h-screen bg-canvas p-5 text-ink sm:p-12">
    <div className="mx-auto max-w-3xl rounded-xl bg-panel p-5 sm:p-8">
      <h1 className="mb-2 font-display text-xl">Research billing</h1>
      <p className="mb-8 text-ui text-ink-muted">Agent activity</p>
      <div className="space-y-2">
        {store
          .getSnapshot()
          .items.map((part) =>
            part.type === "systemNote" ? <SystemNoteRow key={part.key} part={part} /> : null,
          )}
      </div>
      <p className="mt-8 text-ui">I’ve checked the connection and resumed the billing research.</p>
    </div>
  </main>,
);
