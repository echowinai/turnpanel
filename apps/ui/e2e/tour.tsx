/** Deterministic tour geometry fixture: production frame, drawer springs, pager, rail and tour. */
import "../src/index.css";
import "../src/sidebar/sidebar.css";
import "@fontsource/bricolage-grotesque/600.css";
import "@fontsource/instrument-sans/400.css";
import { QueryClientProvider } from "@tanstack/react-query";
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import type { ApiClient } from "../src/api/client";
import { ApiProvider, createQueryClient } from "../src/api/hooks";
import { Button } from "../src/design/button";
import { TipProvider } from "../src/design/tip";
import { MotionProvider } from "../src/motion";
import { Rail } from "../src/rail/Rail";
import type { SidebarPage } from "../src/recents/pages";
import { SidebarPages } from "../src/recents/SidebarPages";
import { requestWalkthrough } from "../src/setup/tour";
import { Walkthrough } from "../src/setup/Walkthrough";
import { Frame } from "../src/shell/Frame";
import { useFrameLayout } from "../src/shell/frame-layout";
import { marketing, owner } from "../src/testing/fixtures";

const pages: SidebarPage[] = [
  {
    id: "recents",
    title: "Recent jobs",
    icon: "🕘",
    render: () => (
      <section data-recent-jobs="" className="m-2 rounded-lg bg-sheet p-4">
        <h2 className="text-h3">Recent jobs</h2>
        <p className="mt-4 text-ui text-ink-muted">Plan the spring launch</p>
      </section>
    ),
  },
  {
    id: "widgets",
    title: "Widgets",
    icon: "🧩",
    render: () => (
      <section className="m-2 rounded-lg bg-sheet p-4">
        <div className="flex items-center justify-between">
          <h2 className="text-h3">Widgets</h2>
          <Button aria-label="Edit widgets">Edit</Button>
        </div>
        <p className="mt-4 text-ui text-ink-muted">Computer · Ready</p>
      </section>
    ),
  },
];
const client = {
  getJson: async () => ({ organization: "Northwind Studio", personal: false }),
  callTool: async (name: string) => {
    if (name === "preferences.get") return { walkthroughVersion: 1 };
    if (name === "preferences.set") return { walkthroughVersion: 1 };
    if (name === "people.me") return { person: owner, caller: "session" };
    if (name === "spaces.list") return { items: [marketing] };
    throw new Error(`${name} is not part of this fixture`);
  },
} as unknown as ApiClient;

function Fixture() {
  const layout = useFrameLayout("usr_tour", { pages });
  useEffect(() => {
    document.body.dataset.nav = String(layout.navOpen);
    document.body.dataset.stats = String(layout.statsOpen);
    document.body.dataset.page = layout.page.id;
  }, [layout.navOpen, layout.statsOpen, layout.page.id]);
  return (
    <div className="fixed inset-0 flex flex-col bg-frame text-ink">
      <header
        data-title-bar-colour="default"
        className="flex h-10 shrink-0 items-center justify-between px-2"
      >
        <Button aria-label="Open navigation" onClick={layout.toggleLeft}>
          Menu
        </Button>
        {!layout.belowMd ? <Button onClick={requestWalkthrough}>Take the tour</Button> : null}
        <Button data-recents-toggle="" onClick={layout.toggleRight}>
          Recent
        </Button>
      </header>
      <Frame
        layout={layout}
        renderRail={() => (
          <Rail
            spaces={[marketing]}
            markers={{}}
            selectedId={marketing.id}
            me={owner}
            onSearch={() => {}}
            onNewSpace={() => {}}
          />
        )}
        renderPanel={() => (
          <aside className="h-full p-3">
            <h2 className="text-h3">Marketing</h2>
            <p className="mt-4 text-ui">Jobs</p>
          </aside>
        )}
        renderRecents={(slot) => <SidebarPages spaces={[marketing]} {...slot} />}
      >
        <main className="flex h-full flex-col justify-between bg-sheet p-4">
          <h1 className="text-h2">Start a job</h1>
          <form aria-label="Message" className="rounded-lg bg-well p-3" onSubmit={(e) => e.preventDefault()}>
            <textarea
              aria-label="Message"
              placeholder="What would you like to do?"
              className="w-full bg-transparent"
            />
            <Button aria-label="Model: Example">Example model</Button>
          </form>
        </main>
      </Frame>
      <Walkthrough layout={layout} />
    </div>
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
