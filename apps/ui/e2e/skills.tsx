/** The real Skills page, toolbar and editor with fictional files and deterministic tool responses. */
import "../src/index.css";
import "@fontsource/bricolage-grotesque/600.css";
import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import "@fontsource/ibm-plex-mono/400.css";
import { QueryClientProvider } from "@tanstack/react-query";
import { ApiError, type skillTools } from "@turnpanel/api";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Outlet, Route, Routes } from "react-router";
import type { ApiClient } from "../src/api/client";
import { ApiProvider, createQueryClient } from "../src/api/hooks";
import { TipProvider } from "../src/design/tip";
import { MotionProvider } from "../src/motion";
import { SkillsPage } from "../src/skills/SkillsPage";
import { SpaceToolbar } from "../src/spaces/SpaceToolbar";
import { marketing, owner } from "../src/testing/fixtures";

const doc = [
  "---",
  "name: release-notes",
  "description: Use when turning merged changes into customer-facing release notes.",
  "triggers: release notes, changelog",
  "allowed-tools: Read",
  "---",
  "",
  "# Draft release notes",
  "",
  "Read the [release checklist](references/checklist.md), then write a short summary for customers.",
  "",
  "## Review each change",
  "",
  "1. Check the customer-visible behavior.",
  "2. Group related changes under one heading.",
  "3. Verify links and terminology.",
  "",
  "| Area | Include |",
  "| --- | --- |",
  "| Features | What the customer can do |",
  "| Fixes | The problem that was resolved |",
  "",
  "```bash",
  "git log --oneline",
  "```",
].join("\n");
const files = new Map([
  ["SKILL.md", doc],
  ["references/checklist.md", "Check wording, links and dates.\n"],
  ["scripts/collect.sh", "#!/bin/sh\ngit log --oneline\n"],
]);
const row = (name: string, description: string, overrides: Partial<skillTools.SkillSummary> = {}) => ({
  name,
  description,
  path: `/space/skills/${name}/SKILL.md`,
  thirdParty: false,
  imported: false,
  triggers: [],
  fileCount: 1,
  scripts: [],
  scriptWarning: null,
  selfEvolving: true,
  selfEvolvingLocked: null,
  modifiedAt: "2026-11-17T10:30:00.000Z",
  ...overrides,
});
const source = (
  harness: string,
  path: string,
  options: Partial<skillTools.SkillSource> = {},
): skillTools.SkillSource => ({
  harness,
  path,
  scope: "user",
  readOnly: false,
  synced: false,
  ...options,
});
const releases = row("release-notes", "Use when turning merged changes into customer-facing release notes.", {
  triggers: ["release notes", "changelog"],
  fileCount: 3,
  scripts: ["scripts/collect.sh"],
  imported: true,
  sources: [source("Codex", "~/.codex/skills/release-notes", { synced: true, sharedName: "release-notes" })],
});
const list = [
  releases,
  row("draft-brief", "Use when preparing a weekly project briefing.", {
    nativeId: "11111111111111111111111111111111",
    sources: [source("Claude Code", "~/.claude/skills/draft-brief")],
  }),
  row("check-brand", "Use to review copy against the project style guide.", {
    nativeId: "22222222222222222222222222222222",
    sources: [source("Cursor", "/work/.cursor/rules/check-brand.mdc", { scope: "space" })],
  }),
  row("handoff-notes", "Use when sharing context with the next person on a job."),
  row("diagram-guide", "Use when choosing what to show in a process diagram.", {
    nativeId: "33333333333333333333333333333333",
    readOnly: true,
    sources: [
      source("Claude Code", "~/.claude/plugins/cache/demo/diagrams/1/skills/diagram-guide", {
        readOnly: true,
      }),
    ],
  }),
];

const client = {
  getJson: async () => ({
    items: [
      "skills.find",
      "skills.use",
      "skills.edit",
      "skills.review",
      "skills.remove",
      "skills.copy",
      "skills.export",
      "skills.install",
      "skills.history",
      "skills.configure",
      "skills.rollback",
      "jobs.start",
      "files.read",
      "files.mkdir",
      "files.write",
      "files.transfer",
    ].map((name) => ({ name })),
  }),
  callTool: async (
    name: string,
    input: { path?: string; expectedContent?: string | null; content?: string },
  ) => {
    if (name === "people.me") return { person: owner, caller: "session" };
    if (name === "spaces.list") return { items: [marketing] };
    if (name === "skills.find") return { items: list };
    if (name === "skills.review" || name === "skills.history") return { items: [], current: 1 };
    if (name === "skills.use")
      return {
        ...releases,
        raw: files.get("SKILL.md"),
        instructions: files.get("SKILL.md"),
        files: [...files.keys()],
      };
    if (name === "skills.edit") {
      const path = input.path ?? "SKILL.md";
      if (input.expectedContent !== (files.get(path) ?? null))
        throw new ApiError("conflict", "The file changed on disk.");
      files.set(path, input.content ?? "");
      return {};
    }
    if (name === "files.read") {
      const path = input.path ?? "";
      const content = files.get(path.replace("/space/skills/release-notes/", "")) ?? "";
      return { path, content, encoding: "utf8", size: content.length, more: false };
    }
    throw new Error(`${name} is outside this fixture.`);
  },
} as unknown as ApiClient;

const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
  <BrowserRouter>
    <MotionProvider>
      <ApiProvider client={client}>
        <QueryClientProvider client={createQueryClient(() => {})}>
          <TipProvider>
            <div className="min-h-dvh bg-frame p-2 text-ink lg:flex lg:gap-2">
              <aside className="mb-1 flex shrink-0 flex-col gap-2 rounded-md bg-well p-2 lg:mb-0 lg:w-68">
                <p className="px-2 font-display text-h3 font-semibold">Marketing</p>
                <SpaceToolbar
                  spaceId={marketing.id}
                  sections={["files", "browser", "terminal", "memory", "skills", "automations", "settings"]}
                />
              </aside>
              <div className="min-w-0 flex-1 rounded-lg bg-sheet">
                <Routes>
                  <Route element={<Outlet context={marketing} />}>
                    <Route
                      path="/e2e/skills.html"
                      element={<Navigate to={`/spaces/${marketing.id}/skills`} replace />}
                    />
                    <Route path="/spaces/:id/skills" element={<SkillsPage />} />
                  </Route>
                </Routes>
              </div>
            </div>
          </TipProvider>
        </QueryClientProvider>
      </ApiProvider>
    </MotionProvider>
  </BrowserRouter>,
);
