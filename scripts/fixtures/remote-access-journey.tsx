/** Fictional account responses around the production Account and Remote access components. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import type { ApiClient } from "../../apps/ui/src/api/client";
import { ApiProvider } from "../../apps/ui/src/api/hooks";
import { TipProvider } from "../../apps/ui/src/design/tip";
import { MotionProvider } from "../../apps/ui/src/motion";
import { AccountPage } from "../../apps/ui/src/workspace/Account";
import { TunnelBlock } from "../../apps/ui/src/workspace/RemoteAccess";
import "../../apps/ui/src/index.css";

let paid = new URLSearchParams(location.search).get("paid") === "1";
let hostname: string | null = null;
let capacityFull = new URLSearchParams(location.search).get("full") === "1";
Object.assign(window, {
  finishPreviewCheckout: () => {
    paid = true;
    capacityFull = false;
  },
});
const client = {
  async getJson(path: string) {
    return path === "/api/sign-in/methods"
      ? { personal: true, here: true, turnpanel: true }
      : {
          items: ["tunnel.claim", "tunnel.enable", "tunnel.disable", "tunnel.rename", "tunnel.release"].map(
            (name) => ({ name }),
          ),
        };
  },
  async callTool(name: string, input: { name?: string } = {}) {
    if (name === "people.me")
      return { person: { id: "usr_sam", name: "Sam Rivera", role: "owner", email: "sam@example.org" } };
    if (name === "people.turnpanelLink") return { linked: true, email: "sam@example.org" };
    if (name === "account.get")
      return {
        connected: true,
        email: "sam@example.org",
        plan: "free",
        stale: false,
        addon: { available: true, reason: null },
        features: {
          tunnel: {
            available: paid,
            ...(paid ? {} : { reason: "subscription_required" }),
            purchaseUrl: "https://account.example.org/account/plan",
          },
          hostedModels: { available: false, reason: "not_configured" },
          webSearch: { available: true },
          telemetryLink: { available: true },
        },
      };
    if (name === "tunnel.claim") hostname = `${input.name}.tunnel.example.org`;
    if (name === "tunnel.checkName" && capacityFull)
      throw new Error("Your included computers are all in use.");
    if (name === "tunnel.checkName")
      return { name: input.name, available: true, hostname: `${input.name}.tunnel.example.org` };
    if (name === "tunnel.status" || name === "tunnel.claim")
      return {
        enabled: !!hostname,
        available: paid,
        installed: true,
        frontDoor: true,
        state: hostname ? "connected" : "off",
        address: hostname,
        name: hostname?.split(".")[0] ?? null,
        nameEditable: true,
        suggestedName: "garden-studio",
        reason: null,
        lastError: null,
      };
    return {};
  },
} as unknown as ApiClient;
const account = new URLSearchParams(location.search).get("view") === "account";
const root = document.getElementById("root");
if (!root) throw new Error("Missing journey preview root");
createRoot(root).render(
  <MotionProvider>
    <ApiProvider client={client}>
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
        }
      >
        <TipProvider>
          <MemoryRouter>
            <main className="mx-auto max-w-3xl bg-sheet p-4 sm:p-8">
              {account ? <AccountPage /> : <TunnelBlock />}
            </main>
          </MemoryRouter>
        </TipProvider>
      </QueryClientProvider>
    </ApiProvider>
  </MotionProvider>,
);
