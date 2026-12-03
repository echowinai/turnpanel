/** The inbox with fictional notifications of every kind, for visual review. */
import "../src/index.css";
import "@fontsource/bricolage-grotesque/600.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import "@fontsource/instrument-sans/600.css";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import type { ApiClient } from "../src/api/client";
import { ApiProvider, createQueryClient } from "../src/api/hooks";
import { Page } from "../src/design/kit";
import { TipProvider } from "../src/design/tip";
import { InboxList } from "../src/inbox/InboxList";
import type { Notification } from "../src/inbox/notify";
import { MotionProvider } from "../src/motion";
import { fieldNotes, marketing, owner } from "../src/testing/fixtures";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const note = (over: Partial<Notification> & Pick<Notification, "id" | "title">): Notification => ({
  personId: owner.id,
  type: "job_finished",
  kind: "job.finished",
  priority: "info",
  spaceId: marketing.id,
  body: null,
  link: { route: `/spaces/${marketing.id}/jobs/job_${over.id}` },
  source: { kind: "job" },
  request: null,
  createdAt: ago(5),
  readAt: null,
  ...over,
});

const items: Notification[] = [
  note({
    id: "approve",
    type: "needs_you",
    kind: "job.needs_approval",
    priority: "urgent",
    title: "Run the build script?",
    createdAt: ago(2),
    request: {
      kind: "approval",
      jobId: "job_build",
      requestId: "apr_1",
      summary: "npm run build && npm run deploy:preview",
      options: [
        { id: "a", label: "Allow", kind: "allow_once" },
        { id: "b", label: "Allow for this job", kind: "allow_always" },
        { id: "c", label: "Deny", kind: "reject_once", feedback: true },
      ],
    },
  }),
  note({
    id: "question",
    type: "needs_you",
    kind: "job.question",
    priority: "urgent",
    spaceId: fieldNotes.id,
    title: "Which interviews should I transcribe first?",
    createdAt: ago(14),
    request: { kind: "question", jobId: "job_field", requestId: "q_1", summary: null, options: [] },
  }),
  note({
    id: "failed",
    kind: "job.failed",
    priority: "important",
    title: "Refresh the pricing page failed",
    body: "The dev server exited with code 1 before the preview loaded.",
    createdAt: ago(48),
  }),
  note({
    id: "done",
    title: "Draft the launch post finished",
    body: "The draft is in /work/post.md.",
    createdAt: ago(95),
  }),
  note({
    id: "agent",
    type: "agent",
    kind: "custom:spc_fieldnotes:digest",
    spaceId: fieldNotes.id,
    title: "Weekly digest is ready",
    body: "Twelve new notes, three tagged for follow up.",
    createdAt: ago(60 * 26),
    readAt: ago(60 * 20),
  }),
  note({
    id: "auto",
    type: "automation_failed",
    kind: "automation.failed",
    priority: "important",
    title: "Nightly backup check failed",
    body: "Couldn't reach the backup folder.",
    createdAt: ago(60 * 27),
    readAt: ago(60 * 20),
  }),
  note({
    id: "update",
    type: "system",
    kind: "system.update",
    spaceId: null,
    title: "An update is available",
    body: "Version 2.4 is ready to install.",
    createdAt: ago(60 * 24 * 10),
    readAt: ago(60 * 24 * 9),
  }),
];

const client = {
  getJson: async () => ({ organization: "Northwind Studio", personal: false }),
  callTool: async (name: string) => {
    if (name === "people.me") return { person: owner, caller: "session" };
    if (name === "notifications.list") return { items, next: null, unread: 4 };
    if (name === "notifications.counts") return { unread: 4, urgent: 2, spaces: {} };
    throw new Error(`Unexpected tool ${name}`);
  },
} as unknown as ApiClient;

const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
  <MemoryRouter>
    <MotionProvider>
      <ApiProvider client={client}>
        <QueryClientProvider client={createQueryClient(() => {})}>
          <TipProvider>
            <main className="min-h-dvh bg-frame p-2 text-ink">
              <div className="mx-auto max-w-4xl rounded-lg bg-sheet">
                <Page title="Inbox" description="What needs you and what finished, across your spaces.">
                  <InboxList spaces={[marketing, fieldNotes]} />
                </Page>
              </div>
            </main>
          </TipProvider>
        </QueryClientProvider>
      </ApiProvider>
    </MotionProvider>
  </MemoryRouter>,
);
