import "../src/index.css";
import "@fontsource/bricolage-grotesque/600.css";
import "@fontsource/instrument-sans/400.css";
import "@fontsource/ibm-plex-mono/400.css";
import type { Surface as Document } from "@turnpanel/ui-schema";
import { createRoot } from "react-dom/client";
import { TipProvider } from "../src/design/tip";
import { Surface } from "../src/surfaces";

const token = "fictional".repeat(20);
const surface: Document = {
  version: 1,
  root: {
    type: "stack",
    children: [
      {
        type: "table",
        columns: [
          { key: "draft", label: "Draft ID", mono: true },
          { key: "publish", label: "Publish (MT)", mono: true },
          { key: "updated", label: "updated_at UTC", mono: true },
          { key: "status", label: "Status", badge: true },
          { key: "verdict", label: "Verdict", badge: true },
          { key: "scope", label: "Review scope" },
          { key: "notes", label: "Review notes" },
        ],
        rows: [
          {
            draft: "draft-fern",
            publish: "2026-12-22 14:35",
            updated: "2026-12-22 20:41:09",
            status: "scheduled",
            verdict: "REVISE",
            scope: "Release copy and screenshots",
            notes:
              "Confirm the example shows the revised workflow and includes the fictional Fern Studio workspace.",
          },
          {
            draft: token,
            publish: "2026-12-23 09:00",
            updated: "2026-12-22 21:02:13",
            status: "pending",
            verdict: "HOLD",
            scope: "Editorial",
            notes: token,
          },
        ],
        filterKey: "status",
        searchable: true,
        exportable: true,
      },
      { type: "badge", text: token.slice(0, 40) },
      {
        type: "list",
        items: [{ title: "Fern Studio editorial checklist", detail: token, badge: token.slice(0, 40) }],
      },
      {
        type: "metric",
        label: "Items reviewed",
        value: "12,481",
        unit: "drafts",
        change: token.slice(0, 40),
      },
      {
        type: "board",
        items: [{ id: "review", title: token.slice(0, 80), status: "todo", priority: "High" }],
        allowAdd: true,
      },
    ],
  },
};
const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "dark";
const canvas = params.get("host") === "canvas";
const renderer = (
  <Surface surface={surface} framed={!canvas} title="Fictional editorial review" host={{ onOutcome() {} }} />
);
const root = document.getElementById("root");
if (!root) throw new Error("Missing surface fixture root");
createRoot(root).render(
  <TipProvider>
    <main className="mx-auto w-full max-w-[1100px] min-w-0">
      {canvas ? (
        <div data-surface-pane data-layout="single" className="tp-surface-pane tp-canvas-pane">
          <div className="tp-surface-pane-body">{renderer}</div>
        </div>
      ) : (
        renderer
      )}
    </main>
  </TipProvider>,
);
