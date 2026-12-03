/** Deterministic fictional calls rendered by the production tool components. */
import "../src/index.css";
import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import { createRoot } from "react-dom/client";
import { ToolGroupRow, ToolRow } from "../src/jobs/ToolCalls";
import type { ToolCall } from "../src/jobs/transcript";

const calls: ToolCall[] = [
  { name: "mcp.turnpanel.files_read", input: { path: "/work/readme.md" } },
  {
    name: "mcp.turnpanel.apps_write",
    input: { appId: "app_demo" },
    display: { objectName: "Leads tracker" },
  },
  { name: "mcp.turnpanel.apps_test", input: { appId: "app_demo" }, display: { objectName: "Leads tracker" } },
].map((call, index) => ({
  ...call,
  type: "tool",
  key: String(index),
  callId: String(index),
  title: call.name,
  status: "ok",
  category: "turnpanel",
  locations: [],
  output: "",
  startedAt: "2026-11-16T10:00:00Z",
}));
const first = calls[0];
if (!first) throw new Error("Missing review call");
const root = document.getElementById("root");
if (!root) throw new Error("Missing review root");
createRoot(root).render(
  <main className="min-h-screen bg-canvas p-5 text-ink sm:p-12">
    <div className="mx-auto max-w-3xl space-y-6 rounded-xl bg-panel p-5 sm:p-8">
      <h1 className="text-xl">Leads tracker</h1>
      <ToolGroupRow group={{ type: "toolGroup", key: "demo", category: "turnpanel", calls }} live />
      <ToolRow call={{ ...first, key: "running", status: "running" }} />
    </div>
  </main>,
);
