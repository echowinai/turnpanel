import { lazy, Suspense, useEffect, useState } from "react";
import type { FrameLayout } from "../shell/frame-layout";
import { BELOW_MD } from "../shell/frame-layout";
import { useMedia } from "../shell/persist";
import { usePreferences } from "../workspace/preferences";
import { START_WALKTHROUGH_EVENT, shouldShowWalkthrough, WALKTHROUGH_VERSION } from "./tour";

const DesktopWalkthrough = lazy(() =>
  import("./WalkthroughOverlay").then((m) => ({ default: m.DesktopWalkthrough })),
);

/**
 * The product tour that follows setup (v1's portal walkthrough). Mounted once inside the signed-in shell, so
 * it can never appear during setup. Escape, Skip and a click on the dimmed area all dismiss it, and a click
 * on the highlighted control itself goes through to the control and dismisses the tour too: the first real
 * action is never blocked.
 *
 * The spotlight overlay chunk is loaded lazily only when the tour is due or explicitly replayed, keeping
 * returning sessions free of its JS cost.
 */
export function Walkthrough({ layout }: { layout?: FrameLayout }) {
  const belowMd = useMedia(BELOW_MD);
  const { preferences, setPreferences, loaded } = usePreferences();
  const [replayed, setReplayed] = useState(false);

  useEffect(() => {
    if (belowMd) {
      setReplayed(false);
      return;
    }
    const onReplay = () => setReplayed(true);
    window.addEventListener(START_WALKTHROUGH_EVENT, onReplay);
    return () => window.removeEventListener(START_WALKTHROUGH_EVENT, onReplay);
  }, [belowMd]);

  // Unmounting cancels pending opens, geometry frames and listeners and restores drawer intent.
  // It deliberately does not use the explicit-dismissal path that writes completion.
  if (belowMd || !loaded) return null;
  if (!replayed && !shouldShowWalkthrough(preferences.walkthroughVersion)) return null;
  return (
    <Suspense fallback={null}>
      <DesktopWalkthrough
        layout={layout}
        version={preferences.walkthroughVersion}
        startOpen={replayed}
        onComplete={() => setPreferences({ walkthroughVersion: WALKTHROUGH_VERSION })}
      />
    </Suspense>
  );
}
