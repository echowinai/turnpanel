import { ArrowsPointingOutIcon, ChevronDownIcon } from "@heroicons/react/24/outline";
import { useEffect } from "react";
import { Link } from "react-router";
import { spacePath } from "../spaces/sections";
import { drawerControl } from "./drawer";
import { useSpaceTerminals } from "./TerminalPage";
import { TerminalSurface } from "./TerminalSurface";

/** Loaded on demand the first time the quick terminal opens, keeping xterm out of the main bundle. */
export default function QuickTerminalContent({ spaceId }: { spaceId: string }) {
  const tabs = useSpaceTerminals(spaceId, true);

  useEffect(() => {
    void tabs?.restore(true);
  }, [tabs]);

  if (!tabs) return null;

  return (
    <TerminalSurface
      tabs={tabs}
      variant="drawer"
      onLastClosed={drawerControl.hide}
      trailing={
        <>
          <Link
            to={spacePath(spaceId, "terminal")}
            aria-label="Open the Terminal page"
            title="Open the Terminal page"
            onClick={drawerControl.hide}
            className="inline-flex size-8 items-center justify-center rounded-full text-ink-muted hover:bg-wash hover:text-ink"
          >
            <ArrowsPointingOutIcon aria-hidden="true" className="size-4" />
          </Link>
          <button
            type="button"
            aria-label="Hide the quick terminal"
            title="Hide the quick terminal"
            onClick={drawerControl.hide}
            className="inline-flex size-8 items-center justify-center rounded-full text-ink-muted hover:bg-wash hover:text-ink"
          >
            <ChevronDownIcon aria-hidden="true" className="size-4" />
          </button>
        </>
      }
    />
  );
}
