/** Ticket #166 review fixture: real new job and setup UI with fictional, deterministic tool responses. */
import "../src/index.css";
import "@fontsource/bricolage-grotesque/600.css";
import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Outlet, Route, Routes } from "react-router";
import type { ApiClient } from "../src/api/client";
import { ApiProvider, createQueryClient } from "../src/api/hooks";
import { TipProvider } from "../src/design/tip";
import { NewJob } from "../src/jobs/NewJob";
import { MotionProvider } from "../src/motion";
import { ToolsSettings } from "../src/settings/Tools";
import { marketing, owner } from "../src/testing/fixtures";

const capabilities = {
  anyModel: false,
  steering: true,
  compaction: true,
  modelSwitch: true,
  images: true,
  nativeSkills: false,
};
const modes = [
  { id: "ask", label: "Ask first", description: "Asks before running commands." },
  { id: "review", label: "Review changes", description: "Prompts before writing files." },
];
const reasoning = {
  id: "effort",
  kind: "select",
  label: "Reasoning",
  choices: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium", isDefault: true },
    { id: "high", label: "High" },
    { id: "xhigh", label: "Extra high" },
    { id: "max", label: "Max" },
  ],
};
const base = {
  installed: true,
  builtIn: false,
  version: "1.0.0",
  pinnedVersion: "1.0.0",
  health: { state: "ok" },
  permissionMode: "ask",
  permissionModes: modes,
  accountScope: "person",
  logins: [],
  capabilities,
};
let signedIn = false;
const rows = () => [
  {
    ...base,
    id: "pi",
    label: "Pi",
    loginFlow: "none",
    builtIn: true,
    capabilities: { ...capabilities, anyModel: true },
  },
  {
    ...base,
    id: "codex",
    label: "Codex",
    loginFlow: "device_code",
    logins: [{ personId: owner.id, state: "signed_in" }],
  },
  {
    ...base,
    id: "claude-code",
    label: "Claude Code",
    loginFlow: "copy_code",
    logins: signedIn ? [{ personId: owner.id, state: "signed_in" }] : [],
  },
  {
    ...base,
    id: "cursor",
    label: "Cursor",
    installed: false,
    loginFlow: "device_code",
    accountScope: "space",
  },
];
const client = {
  getJson: async () => ({
    items: ["harnesses.login", "harnesses.install", "providers.set", "jobs.start"].map((name) => ({ name })),
  }),
  callTool: async (name: string, input: { code?: string }) => {
    if (name === "people.me") return { person: owner, caller: "session" };
    if (name === "harnesses.list") return { items: rows() };
    if (name === "harnesses.accounts") return { items: [{ harness: "codex", method: "sign_in" }] };
    if (name === "models.list")
      return {
        items: Array.from({ length: 20 }, (_, i) => ({
          id: `garden/model-${i + 1}`,
          name: `Garden model ${i + 1}`,
          provider: "garden",
          kind: "provider",
          state: "available",
          capabilities: { tools: true },
        })),
        hostedModels: { available: false },
      };
    if (name === "files.list") return { entries: [] };
    if (name === "jobs.list" || name === "skills.find") return { items: [] };
    if (name === "space.settings.get") return {};
    if (name === "spaces.list") return { items: [marketing] };
    if (name === "voice.settings.get") return { settings: {}, effective: {} };
    if (name === "harnesses.models")
      return {
        defaultModel: "default",
        items: [
          { id: "default", label: "Default", resolvesTo: "GPT-6.2-Sol", options: [reasoning] },
          { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", options: [reasoning] },
          { id: "gpt-6.2-astra", label: "GPT-6.2-Astra", options: [reasoning] },
        ],
      };
    if (name === "harnesses.login") {
      if (input.code) {
        signedIn = true;
        return { state: "signed_in" };
      }
      return {
        loginId: "req_garden",
        flow: "copy_code",
        url: "https://example.test/sign-in",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      };
    }
    if (name === "harnesses.loginStatus")
      return { state: signedIn ? "signed_in" : "pending", accountLabel: null };
    throw new Error(`${name} is not part of this fixture`);
  },
} as unknown as ApiClient;
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
  <StrictMode>
    <BrowserRouter>
      <MotionProvider>
        <ApiProvider client={client}>
          <QueryClientProvider client={createQueryClient(() => {})}>
            <TipProvider>
              <div className="min-h-dvh bg-sheet text-ink">
                <Routes>
                  <Route element={<Outlet context={marketing} />}>
                    <Route path="/e2e/new-job-harness.html" element={<NewJob />} />
                    <Route path="/spaces/:id/settings/tools" element={<ToolsSettings />} />
                  </Route>
                </Routes>
              </div>
            </TipProvider>
          </QueryClientProvider>
        </ApiProvider>
      </MotionProvider>
    </BrowserRouter>
  </StrictMode>,
);
