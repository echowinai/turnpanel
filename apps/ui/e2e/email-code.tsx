/** The emailed sign-in code step with a fictional address, for layout checks on narrow screens. */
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
import { EmailCodeStep } from "../src/auth/EmailCode";
import { MotionProvider } from "../src/motion";

const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
const posted: unknown[] = [];
(window as unknown as { posted: unknown[] }).posted = posted;

const client = {
  postJson: async (path: string, body: unknown) => {
    posted.push({ path, body });
    // Never answers, so the filled boxes stay on screen for the check.
    return new Promise(() => {});
  },
} as unknown as ApiClient;

const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
  <MemoryRouter>
    <MotionProvider>
      <ApiProvider client={client}>
        <QueryClientProvider client={createQueryClient(() => {})}>
          <EmailCodeStep
            challenge={{
              challenge: "chl-example",
              email: "ada@example.org",
              purpose: "sign_in",
              expiresAt: inMinutes(10),
              resendAt: inMinutes(0.5),
              attemptsLeft: 5,
            }}
            onVerified={() => {}}
            onRestart={() => {}}
          />
        </QueryClientProvider>
      </ApiProvider>
    </MotionProvider>
  </MemoryRouter>,
);
