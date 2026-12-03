import { runsOnHost, type Space } from "@turnpanel/api";
import { SpaceGlyph } from "../rail/SpaceTile";
import { statusWord } from "./status";

/**
 * Name, node and runtime status (screens.md §2). The status shows only when the VM isn't simply running.
 */
export function SpaceHeader({ space }: { space: Space }) {
  const status = statusWord(space.status);
  return (
    <header className="flex items-center gap-3 px-3 py-2">
      <SpaceGlyph space={space} />
      <div className="min-w-0">
        <h1 className="truncate font-display text-h3 font-semibold">{space.name}</h1>
        <p className="truncate text-micro text-ink-subtle">
          {runsOnHost(space) ? `On ${space.homeNodeName}, the host computer` : `On ${space.homeNodeName}`}
          {status ? <span className="text-ink-muted">{`, ${status.toLowerCase()}`}</span> : null}
        </p>
      </div>
    </header>
  );
}
