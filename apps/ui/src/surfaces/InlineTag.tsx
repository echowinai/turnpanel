import { type InlineTag as InlineTagData, tagToSurface } from "@turnpanel/ui-schema";
import { Surface, type SurfaceHost } from "./Surface";

/** One inline tag from an assistant message (surfaces.md §1), drawn through the same renderer as `ui.show`. */
export function InlineTag({ tag, host }: { tag: InlineTagData; host: SurfaceHost }) {
  return <Surface surface={tagToSurface(tag)} host={host} framed={false} />;
}
