/** Real menu and dialog with fictional data for visual review. */
import "../src/index.css";
import "@fontsource/bricolage-grotesque/600.css";
import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import { QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import type { ApiClient } from "../src/api/client";
import { ApiProvider, createQueryClient } from "../src/api/hooks";
import { Button } from "../src/design/button";
import { TipProvider } from "../src/design/tip";
import { MoveJobDialog } from "../src/jobs/MoveJobDialog";
import { MotionProvider } from "../src/motion";
import { JobMenu } from "../src/recents/JobMenu";
import { makeJob, makeSpace, owner } from "../src/testing/fixtures";

const source = makeSpace({ id: "spc_alpha", name: "Design studio" });
const target = makeSpace({ id: "spc_beta", name: "Website" });
const job = makeJob({
  id: "job_demo",
  title: "🎨 Refresh the landing page",
  spaceId: source.id,
  status: "idle",
});
const client = {
  getJson: async () => ({ organization: "Northwind Studio", personal: false }),
  callTool: async (name: string) => {
    if (name === "people.me") return { person: owner, caller: "session" };
    if (name === "spaces.list") return { items: [source, target] };
    if (name === "harnesses.list") return { items: [] };
    if (name === "jobs.movePlan")
      return {
        sourceName: source.name,
        targetName: target.name,
        running: false,
        jobIds: [job.id, "job_helper"],
        folders: [{ path: "/work/website", bytes: 1835008 }],
        warnings: [
          "The conversation, history, pins, attachments and all helpers move together.",
          "Workspace files stay in the source unless you select folders to copy. The agent continues in the target space's /work; paths may differ.",
          "The harness starts a new session from the conversation on the next turn.",
          "Environment variables and secrets stay behind; the target space's settings apply.",
          "Integrations and GitHub connections stay behind; the target space's accounts apply.",
          "Browser tabs and sign-ins, port forwards and app links stay in the source space.",
          "Jobs started by apps or automations cannot be moved.",
        ],
      };
    throw new Error(`Unexpected tool ${name}`);
  },
} as unknown as ApiClient;
function Fixture() {
  const [menu, setMenu] = useState(false);
  const [moving, setMoving] = useState(false);
  return (
    <main className="fixed inset-0 bg-frame p-8 text-ink">
      <h1 className="font-display text-h2">{source.name}</h1>
      <div className="mt-6 flex max-w-sm items-center justify-between rounded-md bg-sheet p-4">
        <span>{job.title}</span>
        <Button variant="neutral" onClick={() => setMenu(true)}>
          Job actions
        </Button>
      </div>
      {menu ? (
        <JobMenu
          anchor={{ x: 220, y: 170 }}
          job={job}
          space={source}
          deferInteraction={false}
          onClose={() => setMenu(false)}
          onOpen={() => {}}
          onStartRename={() => {}}
          onDelete={() => {}}
          onArchive={() => {}}
          onCompact={() => {}}
          onCopied={() => {}}
          onMove={() => setMoving(true)}
        />
      ) : null}
      {moving ? <MoveJobDialog jobId={job.id} spaceId={source.id} onClose={() => setMoving(false)} /> : null}
    </main>
  );
}
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
  <MemoryRouter>
    <MotionProvider>
      <ApiProvider client={client}>
        <QueryClientProvider client={createQueryClient(() => {})}>
          <TipProvider>
            <Fixture />
          </TipProvider>
        </QueryClientProvider>
      </ApiProvider>
    </MotionProvider>
  </MemoryRouter>,
);
