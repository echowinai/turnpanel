/** Visual review fixture using the real title bar and picker with deterministic data. */
import "../src/index.css";
import "../src/sidebar/sidebar.css";
import "@fontsource/bricolage-grotesque/600.css";
import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import { ClockIcon } from "@heroicons/react/24/outline";
import { QueryClientProvider } from "@tanstack/react-query";
import { settingsTools } from "@turnpanel/api";
import { TITLE_BAR_PRESETS } from "@turnpanel/tokens";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import type { ApiClient } from "../src/api/client";
import { ApiProvider, createQueryClient } from "../src/api/hooks";
import { TipProvider } from "../src/design/tip";
import { MotionProvider } from "../src/motion";
import { Sheet } from "../src/shell/Sheet";
import { TitleBar } from "../src/shell/TitleBar";
import { WithSettings } from "../src/workspace/settings-common";
import { TitleBarColourGroup } from "../src/workspace/TitleBarColour";

Object.assign(window, {
  __TAURI__: {
    core: {
      invoke: async (command: string) =>
        command === "window_state"
          ? { maximized: false, fullScreen: false, pageControls: true, macInset: 0 }
          : null,
    },
    event: { listen: async () => () => {} },
  },
});
let colour: settingsTools.TitleBarColour = "ocean";
const settings = () => ({ titleBarColour: colour, managed: [], name: "Northwind Studio" });
const client = {
  getJson: async () => ({ organization: "Northwind Studio", titleBarColour: colour, personal: false }),
  callTool: async (name: string, input: { titleBarColour?: settingsTools.TitleBarColour }) => {
    if (name === "people.me") return { person: { id: "usr_sam", role: "owner" }, caller: "session" };
    if (name === "settings.set") colour = input.titleBarColour ?? colour;
    if (name === "settings.get" || name === "settings.set") return settings();
    if (name === "notifications.list") return { items: [], unread: 0, next: null };
    return {};
  },
} as unknown as ApiClient;
const queryClient = createQueryClient(() => {});
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
  <MemoryRouter>
    <MotionProvider>
      <ApiProvider client={client}>
        <QueryClientProvider client={queryClient}>
          <TipProvider>
            <main className="flex flex-col gap-4 bg-sheet p-6 text-ink">
              <h1 className="font-display text-h2">Organization title bar colours</h1>
              {settingsTools.TITLE_BAR_COLOURS.map((value) => (
                <section key={value} data-preset={value} className="flex flex-col gap-2">
                  <h2 className="text-ui font-medium">
                    {value === "default" ? "Default" : TITLE_BAR_PRESETS[value].name}
                  </h2>
                  <TitleBar
                    previewColour={value}
                    nav={null}
                    searchHint="Ctrl K"
                    onSearch={() => {}}
                    recentsToggle={
                      <button
                        type="button"
                        aria-label="History"
                        className="inline-flex size-10 items-center justify-center rounded-sm text-ink-muted hover:bg-wash"
                      >
                        <ClockIcon className="size-5" />
                      </button>
                    }
                    openJob={{
                      title: "Review the garden shop launch plan and prepare the next release with the team",
                      status: "waiting",
                    }}
                  />
                </section>
              ))}
              {(["default", "ocean"] as const).map((colour) => (
                <section key={colour} data-spacing-example={colour} className="flex flex-col bg-frame">
                  <TitleBar
                    previewColour={colour}
                    nav={null}
                    searchHint="Ctrl K"
                    onSearch={() => {}}
                    recentsToggle={null}
                  />
                  {/* The shell's frame below the bar: the rail with its inner corner, the panel, then the sheet. */}
                  <div className="group/frame flex h-48" data-panel="on">
                    <div className="chrome-inner-corner relative mb-2 w-18 shrink-0 rounded-br-lg bg-rail" />
                    <div className="w-48 shrink-0 px-2 pt-2 text-ui text-ink-muted">Panel</div>
                    <Sheet label="Rounded content below the coloured title bar">
                      <div className="p-6 text-ui">Rounded content meets the title bar.</div>
                    </Sheet>
                  </div>
                </section>
              ))}
              <section className="max-w-3xl" data-picker>
                <WithSettings label="this instance">
                  {(settings) => <TitleBarColourGroup settings={settings} />}
                </WithSettings>
              </section>
            </main>
          </TipProvider>
        </QueryClientProvider>
      </ApiProvider>
    </MotionProvider>
  </MemoryRouter>,
);
