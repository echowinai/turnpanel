/**
 * Review fixture for ticket #161: the real rail and space picker with deterministic data, each opening the real
 * New space dialog. `?phone` lays them out as the phone drawer does: the icon-only rail beside the panel.
 */
import "../src/index.css";
import "../src/sidebar/sidebar.css";
import "@fontsource/bricolage-grotesque/600.css";
import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import { QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import type { ApiClient } from "../src/api/client";
import { ApiProvider, createQueryClient } from "../src/api/hooks";
import { TipProvider } from "../src/design/tip";
import { useKeyboardOpen } from "../src/design/useKeyboardOpen";
import { MotionProvider } from "../src/motion";
import { Rail } from "../src/rail/Rail";
import { SpaceSelector } from "../src/sidebar/SpaceSelector";
import { NewSpaceDialog } from "../src/spaces/NewSpaceDialog";
import { fieldNotes, makeSpace, marketing, owner, superSpace } from "../src/testing/fixtures";

const garden = makeSpace({ id: "spc_garden", name: "Garden shop", icon: "🌱" });
const spaces = [marketing, fieldNotes, garden, superSpace];
const client = {
  getJson: async () => ({ organization: "Northwind Studio", personal: false }),
  callTool: async (name: string) => {
    if (name === "people.me") return { person: owner, caller: "session" };
    if (name === "spaces.list") return { items: spaces };
    throw new Error(`${name} is not part of this fixture`);
  },
} as unknown as ApiClient;

function Fixture() {
  useKeyboardOpen();
  const [open, setOpen] = useState(false);
  const opened = () => {
    document.body.dataset.newSpaceFrom = String(Number(document.body.dataset.newSpaceFrom ?? 0) + 1);
    setOpen(true);
  };
  return (
    <div className="fixed inset-0 flex bg-frame text-ink">
      <Rail
        spaces={spaces}
        markers={{}}
        selectedId={marketing.id}
        me={owner}
        onSearch={() => {}}
        onNewSpace={opened}
      />
      <aside className="flex w-72 shrink-0 flex-col bg-frame px-2 pt-2">
        <SpaceSelector
          space={marketing}
          spaces={spaces}
          markers={{}}
          layout={{ order: [], more: [] }}
          canCreate
          menu={() => []}
          renamingId={null}
          onRenamingChange={() => {}}
          onRename={() => {}}
          onNewSpace={opened}
          onNewJobIn={() => {}}
        />
      </aside>
      <NewSpaceDialog open={open} onOpenChange={setOpen} />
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
