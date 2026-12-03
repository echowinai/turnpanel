/** Browser smoke fixture: production shell primitives, fictional job content, no server or consent flow. */
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { Button, field } from "../../apps/ui/src/design/button";
import { MotionProvider } from "../../apps/ui/src/motion";
import { Frame } from "../../apps/ui/src/shell/Frame";
import { useFrameLayout } from "../../apps/ui/src/shell/frame-layout";
import { Sheet } from "../../apps/ui/src/shell/Sheet";
import "../../apps/ui/src/index.css";

function Preview() {
  const layout = useFrameLayout("person_preview");
  return (
    <div className="signed-in-shell fixed inset-0 flex flex-col bg-frame">
      <header className="title-bar flex h-12 shrink-0 items-center gap-2 px-2">
        <Button onClick={layout.toggleLeft}>Navigation</Button>
        <span className="flex-1 truncate font-display">Garden studio</span>
        <Button onClick={layout.toggleRight}>Recent jobs</Button>
      </header>
      <Frame
        layout={layout}
        renderRail={() => (
          <nav
            aria-label="Spaces"
            className="flex h-full w-[72px] shrink-0 flex-col items-center gap-3 bg-rail py-4"
          >
            <span>🌱</span>
            <span>📚</span>
          </nav>
        )}
        renderPanel={() => (
          <aside aria-label="Space panel" className="h-full p-4">
            <h2 className="font-display">Garden studio</h2>
            <p className="mt-6 text-ui">Jobs</p>
            <p className="mt-3 text-ui">🌿 Plan the garden</p>
            <Button className="mt-6" onClick={layout.closeNav}>
              Close navigation
            </Button>
          </aside>
        )}
        renderRecents={({ collapsed, onToggle }) => (
          <aside aria-label="Recent jobs" className="h-full w-full p-3" data-collapsed={collapsed}>
            <Button onClick={onToggle}>Recent</Button>
            {!collapsed && (
              <>
                <h2 className="mt-6 font-display">Recent jobs</h2>
                <p className="mt-4 text-ui">🌿 Plan the garden</p>
                <p className="mt-3 text-ui">📖 Choose the seeds</p>
              </>
            )}
          </aside>
        )}
      >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <Sheet label="Plan the garden">
            <div className="p-6">
              <h1 className="font-display text-h2">Plan the garden</h1>
              {Array.from({ length: 24 }, (_, i) => (
                <p key={i} className="mt-6 rounded-md bg-well p-4 text-body">
                  {i + 1}. Leave room for herbs and flowers beside the path.
                </p>
              ))}
            </div>
          </Sheet>
          <div className="p-3">
            <label className="text-ui" htmlFor="draft">
              Message
            </label>
            <textarea id="draft" className={field} placeholder="Continue planning…" />
          </div>
        </div>
      </Frame>
    </div>
  );
}
const root = document.getElementById("root");
if (!root) throw new Error("Missing smoke root");
createRoot(root).render(
  <MemoryRouter>
    <MotionProvider>
      <Preview />
    </MotionProvider>
  </MemoryRouter>,
);
