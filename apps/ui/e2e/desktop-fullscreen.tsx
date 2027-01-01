/** The real Desktop page under the real title bar, fed a drawn picture instead of anyone's desktop. */
import "../src/index.css";
import "@fontsource/bricolage-grotesque/600.css";
import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import "@fontsource/instrument-sans/600.css";
import { QueryClientProvider } from "@tanstack/react-query";
import { encodeLiveFrame } from "@turnpanel/api/browser-live";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import type { ApiClient } from "../src/api/client";
import { ApiProvider, createQueryClient, StreamProvider } from "../src/api/hooks";
import type { StreamClient } from "../src/api/stream";
import { DesktopPage } from "../src/DesktopPage";
import { TipProvider } from "../src/design/tip";
import { MotionProvider } from "../src/motion";
import { Sheet } from "../src/shell/Sheet";
import { TitleBar } from "../src/shell/TitleBar";
import { marketing } from "../src/testing/fixtures";

/** A made-up desktop: one window whose title bar meets the top edge, and the bar along the bottom. */
async function picture() {
  const canvas = new OffscreenCanvas(1280, 800);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("No canvas");
  const box = (colour: string, x: number, y: number, w: number, h: number) => {
    ctx.fillStyle = colour;
    ctx.fillRect(x, y, w, h);
  };
  const text = (value: string, x: number, y: number, colour = "#ecf1fb") => {
    ctx.fillStyle = colour;
    ctx.font = "16px sans-serif";
    ctx.fillText(value, x, y);
  };
  box("#233047", 0, 0, 1280, 800);
  box("#191f2c", 0, 0, 1280, 28);
  text("Notes: garden shop launch", 12, 19);
  text("×", 1258, 20, "#ff949b");
  box("#f5f7fd", 0, 28, 1280, 734);
  text("Order seed packets and write the opening hours.", 40, 90, "#0f152b");
  box("#121824", 0, 762, 1280, 38);
  text("◆ TurnPanel      Files      Terminal", 20, 787, "#95dfed");
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 });
  return new Uint8Array(await blob.arrayBuffer());
}

const inputs: unknown[] = [];
Object.assign(window, { desktopInputs: inputs });
const frame = encodeLiveFrame("view", {
  width: 1280,
  height: 800,
  seq: 1,
  keyframe: true,
  codec: "jpeg",
  captureTime: 1,
  payload: await picture(),
});
const stream = {
  open(topic: string, handlers: Parameters<StreamClient["open"]>[1]) {
    if (topic.startsWith("desktop:"))
      setTimeout(() => {
        handlers.onEvent({ control: false, browser: true });
        handlers.onBinary(frame, "view");
      }, 50);
    return {
      input(value: { action: string }) {
        inputs.push(value);
        if (value.action === "take" || value.action === "release")
          setTimeout(() => handlers.onEvent({ control: value.action === "take", browser: true }), 20);
      },
      close() {},
    };
  },
  close() {},
  onStatusChange: () => () => {},
  currentStatus: () => "open",
} as unknown as StreamClient;
const client = {
  getJson: async () => ({ items: [], titleBarColour: "default", personal: false }),
  callTool: async (name: string) =>
    name === "people.me" ? { person: { id: "usr_sam", role: "owner" }, caller: "session" } : { items: [] },
} as unknown as ApiClient;
const space = { ...marketing, sandbox: "container" as const };
const queryClient = createQueryClient(() => {});
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
  <MemoryRouter>
    <MotionProvider>
      <ApiProvider client={client}>
        <QueryClientProvider client={queryClient}>
          <StreamProvider client={stream}>
            <TipProvider>
              <div className="signed-in-shell fixed inset-0 flex flex-col bg-rail text-ink">
                <TitleBar nav={null} searchHint="Ctrl K" onSearch={() => {}} recentsToggle={null} />
                <div className="flex min-h-0 flex-1">
                  <Sheet label={space.name}>
                    <Routes>
                      <Route element={<Outlet context={space} />}>
                        <Route path="*" element={<DesktopPage />} />
                      </Route>
                    </Routes>
                  </Sheet>
                </div>
              </div>
            </TipProvider>
          </StreamProvider>
        </QueryClientProvider>
      </ApiProvider>
    </MotionProvider>
  </MemoryRouter>,
);
