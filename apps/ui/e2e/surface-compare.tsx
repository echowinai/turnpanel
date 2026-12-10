/** The compare surface from the legacy-recordings bug report, in panes of different widths in one wide window. */
import "../src/index.css";
import "@fontsource/bricolage-grotesque/600.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import "@fontsource/instrument-sans/600.css";
import type { Surface as SurfaceDoc } from "@turnpanel/ui-schema";
import { createRoot } from "react-dom/client";
import { TipProvider } from "../src/design/tip";
import { Surface } from "../src/surfaces/Surface";

const surface: SurfaceDoc = {
  version: 1,
  root: {
    type: "compare",
    action: "pick_option",
    options: [
      {
        id: "delete",
        name: "Delete after rollback window",
        icon: "🗑️",
        price: "$0/mo",
        tag: "Matches D160",
        recommended: true,
        specs: {
          Saves: "$21.5/mo (~$258/yr)",
          Effort: "1 lifecycle rule or a batch delete",
          Reversible: "No",
          "Customer access": "None today anyway, since V3 doesn't link these files",
          Risk: "Any contractual or legal need to keep old audio. Check legal holds first.",
        },
      },
      {
        id: "s3",
        name: "Export to S3 Glacier Deep Archive",
        icon: "🧊",
        price: "≈ $1.4/mo",
        tag: "Cold insurance",
        specs: {
          Saves: "~$20/mo",
          Effort: "One-off copy job (R2 egress is free, about $18 in S3 PUTs)",
          Reversible: "Yes, with 12-48 h restores",
          "Customer access": "Restore by hand on request",
          Risk: "Adds an AWS dependency and a data-processor entry",
        },
      },
      {
        id: "opus",
        name: "Transcode WAV → Opus, keep in R2 IA",
        icon: "🎙️",
        price: "≈ $2-3/mo",
        tag: "Keep it playable",
        specs: {
          Saves: "~$19/mo (≈ 8-10× smaller)",
          Effort: "Batch Worker/container job over 355k files, then relink in call_details",
          Reversible: "Lossy, but speech stays fine",
          "Customer access": "Could be relinked so the play button works again",
          Risk: "Reverses D160 (30-day ceiling). Needs an owner decision.",
        },
      },
    ],
  },
};

const widths = [320, 480, 640, 960, 1280];
createRoot(document.getElementById("root") as HTMLElement).render(
  <TipProvider>
    <div style={{ display: "flex", flexDirection: "column", gap: 24, padding: 16 }}>
      {widths.map((w) => (
        <div key={w} data-pane={w} style={{ width: w, maxWidth: "100%" }}>
          <Surface surface={surface} host={{ onOutcome: async () => {} }} />
        </div>
      ))}
    </div>
  </TipProvider>,
);
